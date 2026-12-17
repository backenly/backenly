export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { clampIsPublic } from '@/lib/storage/access-policy'
import { v1ApiMiddleware, requirePermission, requireCapability, requireStorageWriter, requireUploadRule, type UploadingFile } from '@/lib/api/v1/middleware'
import { uploadsForCreatedBucket, decidedByPolicies } from '@/lib/storage/upload-access'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { storageService } from '@/lib/services/storage'
import { prisma } from '@/lib/db'
import { processImage, mimeToExtension } from '@/lib/storage/image-processor'
import { assertQuotaAvailable, QuotaExceededError } from '@/lib/services/storageQuota'
import { isUploadRejected, MAX_BUFFERED_UPLOAD_BYTES } from '@/lib/storage/upload-policy'
import { uploadRefusalCode } from '@/lib/storage/file-rules'
import { exactObjectName, checksumOf } from '@/lib/storage/object-claims'
import { linkAfterUpload, replacedFileId } from '@/lib/storage/sql-policies'
import { objectName } from '@/lib/storage/object-name'
import path from 'path'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { apiUploader } from '@/lib/storage/uploader'

// ── Global hard limit (defence-in-depth before any bucket config) ──────────
// The file travels through this server in memory, so it is bounded by the
// shared ceiling for buffered uploads (lib/storage/upload-policy.ts, 100 MB),
// which the middleware and Next's body buffer are sized for. The 500 MB default
// this used to state could never be reached. Larger files: /storage/upload-multipart
// or /storage/signed-upload, which bypass the server when STORAGE_DRIVER=s3.
const GLOBAL_MAX_FILE_SIZE_BYTES = Math.min(
  parseInt(process.env.STORAGE_GLOBAL_MAX_FILE_SIZE || String(MAX_BUFFERED_UPLOAD_BYTES), 10),
  Number(MAX_BUFFERED_UPLOAD_BYTES),
)

// Completely blocked file types regardless of bucket settings
const BLOCKED_MIME_TYPES = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'application/x-bat',
  'application/x-csh',
])

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.bash', '.ps1', '.ps2',
  '.app', '.deb', '.rpm', '.msi', '.dmg', '.pkg', '.run',
  '.jar', '.dll', '.so', '.dylib', '.scr', '.vbs',
  '.jse', '.wsf', '.wsh', '.com', '.pif', '.lnk',
])

/**
 * POST /v1/{projectId}/storage/upload
 *
 * Upload a file to a storage bucket.
 * Supports optional image processing via query params:
 *   ?width=800          — resize to max 800px wide (proportional)
 *   ?height=600         — resize to max 600px tall (proportional)
 *   ?format=webp        — convert to webp/jpeg/png
 *   ?quality=85         — lossy quality 1–100 (default 85)
 *
 * Body (multipart/form-data):
 *   file      — the File blob
 *   bucket    — bucket name (default: 'default')
 *   path      — desired file path/name inside the bucket
 *   isPublic  — 'true' | 'false'; absent, the bucket's access policy decides
 *   exact     — 'true': stored under exactly `path`, refused (409 FILE_EXISTS)
 *               if another file holds it, never renamed or replaced
 *               (lib/storage/object-claims.ts)
 *
 * Header x-amz-checksum-sha256 (base64): the bytes' SHA-256, checked before
 * anything is stored. Every upload records the SHA-256 of what it stored.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware

    const permissionCheck = requirePermission(context, ['write', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }
    const writerCheck = requireStorageWriter(context)
    if (writerCheck) return writerCheck

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    // ── Parse multipart form data ─────────────────────────────────────────
    // A body that is not multipart, or one with no Content-Length (which the
    // middleware cannot size up front) that arrived cut short, is the caller's.
    let formData: FormData
    try {
      formData = await request.formData()
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'The upload could not be read as multipart form data.', 400)
    }
    const file = formData.get('file') as File | null
    const bucketName = (formData.get('bucket') as string | null) || 'default'
    const sentPath = (formData.get('path') as string | null) || ''
    // A file follows its bucket unless the upload says otherwise: absent, the
    // bucket's access policy decides (clampIsPublic). Reading absent as false
    // made every file uploaded into a Public bucket private, with expiring links.
    const requestedPublic = formData.get('isPublic')
    const isPublic = requestedPublic === null || requestedPublic === '' ? undefined : requestedPublic === 'true'

    if (!file) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Missing required field: file', 400)
    }
    if (!sentPath) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Missing required field: path', 400)
    }
    // An exact name is checked, never rewritten: an app that names a file by
    // its content finds it under exactly that name. Any other name is kept as
    // sent, in any script, and refused when it cannot be read back as the
    // folders and name it seems to be (lib/storage/object-name.ts).
    const exact = formData.get('exact') === 'true'
    const checked = exact ? exactObjectName(sentPath) : objectName(sentPath)
    if (typeof checked !== 'string') {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, checked.message, 400, { reason: checked.code })
    }
    const filePath = checked
    if (exact) {
      const qs = request.nextUrl.searchParams
      if (qs.has('width') || qs.has('height') || qs.has('format') || qs.has('quality')) {
        return createErrorResponse(ErrorCodes.BAD_REQUEST, 'An exact upload is stored as sent: image processing would change its bytes and name.', 400)
      }
    }
    const declaredChecksum = request.headers.get('x-amz-checksum-sha256')

    // ── Global hard limits (run BEFORE reading full buffer) ───────────────
    const fileExt = path.extname(filePath).toLowerCase()
    const mimeType = file.type || 'application/octet-stream'

    if (BLOCKED_EXTENSIONS.has(fileExt)) {
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        `File extension "${fileExt}" is not allowed for security reasons.`,
        400
      )
    }

    if (BLOCKED_MIME_TYPES.has(mimeType)) {
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        `File type "${mimeType}" is not allowed for security reasons.`,
        400
      )
    }

    if (file.size > GLOBAL_MAX_FILE_SIZE_BYTES) {
      const limitMB = GLOBAL_MAX_FILE_SIZE_BYTES / (1024 * 1024)
      const fileMB = (file.size / (1024 * 1024)).toFixed(1)
      return createErrorResponse(
        ErrorCodes.FILE_TOO_LARGE,
        `File size (${fileMB} MB) exceeds the ${limitMB} MB a single upload may carry. Use a multipart upload for larger files.`,
        413
      )
    }

    // ── Per-project storage quota check (before reading buffer) ──────────
    await assertQuotaAvailable(context.projectId, file.size)

    // ── Resolve bucket (auto-create 'default' if needed) ─────────────────
    let bucketRecord = await prisma.storageBucket.findFirst({
      where: { projectId: context.projectId, name: bucketName },
    })

    if (!bucketRecord) {
      if (bucketName === 'default') {
        // Auto-create a 'default' bucket so SDK users never hit a 404. It is
        // private, and it takes uploads from signed-in users: the SDK uploads
        // here when the app names no bucket, so the upload that creates it,
        // and the app's next ones, go in (lib/storage/upload-access.ts).
        // history: provisioned by the first upload, on the data plane, which never waits for the change lock
        bucketRecord = await prisma.storageBucket.create({
          data: { name: 'default', projectId: context.projectId, isPublic: false, uploadPolicy: uploadsForCreatedBucket('default') },
        })
      } else {
        return createErrorResponse(
          ErrorCodes.NOT_FOUND,
          `Bucket '${bucketName}' not found in this project`,
          404
        )
      }
    }

    // The bucket says who may upload into it: a signed-in end user only where
    // its uploads are signed_in, a service-role key anywhere. Asked before the
    // file is read, so a refused upload reads and stores nothing. Where the
    // project's own policies decide, they are asked about the row the file would
    // have, its SHA-256 included, and about the file it would replace.
    const byPolicies = decidedByPolicies(bucketRecord.uploadPolicy)
    const bucket = bucketRecord
    const mayReplace = byPolicies && !context.apiKey.serviceRole && bucket.overwriteStrategy === 'replace' && !exact
    const read = async () => Buffer.from(new Uint8Array(await file.arrayBuffer()))
    const asStored = async (name: string, bytes: Buffer, type: string): Promise<UploadingFile> => ({
      name,
      size: bytes.length,
      mimeType: type,
      checksumSha256: checksumOf(bytes),
      ...(mayReplace ? { replaces: await replacedFileId(context.projectId, bucket.id, name) } : {}),
    })
    let buffer: Buffer | null = byPolicies ? await read() : null
    let uploading: UploadingFile = buffer ? await asStored(filePath, buffer, mimeType) : { name: filePath, size: file.size, mimeType }
    const uploadRuleCheck = await requireUploadRule(context, bucket, uploading)
    if (uploadRuleCheck) return uploadRuleCheck

    // ── Read file into buffer ─────────────────────────────────────────────
    buffer ??= await read()
    let finalMimeType = mimeType
    let finalPath = filePath

    // ── Optional image processing ─────────────────────────────────────────
    const qs = request.nextUrl.searchParams
    const hasProcessingParams = qs.has('width') || qs.has('height') || qs.has('format') || qs.has('quality')
    let processed = false

    if (hasProcessingParams) {
      const result = await processImage(buffer, mimeType, {
        width:   qs.has('width')   ? parseInt(qs.get('width')!, 10)   : undefined,
        height:  qs.has('height')  ? parseInt(qs.get('height')!, 10)  : undefined,
        format:  qs.get('format') as any ?? undefined,
        quality: qs.has('quality') ? parseInt(qs.get('quality')!, 10) : undefined,
      })

      if (result.processed) {
        processed = true
        buffer = result.buffer
        finalMimeType = result.mimeType

        // Update file extension in path if format changed
        if (result.mimeType !== mimeType) {
          const newExt = mimeToExtension(result.mimeType)
          if (newExt) {
            const currentExt = path.extname(finalPath)
            finalPath = currentExt
              ? finalPath.slice(0, -currentExt.length) + newExt
              : finalPath + newExt
          }
        }

        console.log(
          `[Storage] Image processed: ${(result.originalSize / 1024).toFixed(0)}KB → ` +
          `${(result.finalSize / 1024).toFixed(0)}KB (${Math.round((1 - result.finalSize / result.originalSize) * 100)}% reduction)`
        )
      }
    }

    // Processing made another file of it, often a larger one: the policies are
    // asked about the one that will be stored.
    if (byPolicies && processed) {
      uploading = await asStored(finalPath, buffer, finalMimeType)
      const changed = await requireUploadRule(context, bucket, uploading)
      if (changed) return changed
    }

    // ── Upload to storage service ─────────────────────────────────────────
    const fileRecord = await storageService.uploadFile(
      bucketRecord.id,
      { name: finalPath, buffer, mimeType: finalMimeType },
      // The uploader of record is the END USER from X-User-Token — the
      // identity owner_only policies compare against. The key's platform owner
      // is not an end user, and recording it made owner_only buckets
      // unreadable by their own uploaders. Key-only server calls record null,
      // which owner_only treats as operator-only: closed, not broken.
      // The kind of uploader is recorded beside it, so the console can say an
      // upload came from the public key alone (lib/storage/uploader.ts).
      {
        isPublic,
        projectId: context.projectId,
        uploadedBy: context.endUserId ?? undefined,
        uploader: apiUploader(context),
        exact,
        checksumSha256: declaredChecksum,
        // The file the policies were asked about, or none: never another that took the name since.
        ...(mayReplace ? { replaces: uploading.replaces ?? null } : {}),
      }
    )


    return createSuccessResponse({
      id: fileRecord.id,
      bucket: bucketRecord.name,
      // The name the file got in its bucket: what /storage/sign's `paths`
      // and a listing's `prefix` take. Without `exact`, a name another file
      // holds gets a number (photo_1.png), and this says which. `path` is the
      // storage key, kept as it was.
      name: fileRecord.name,
      path: fileRecord.path,
      url: await linkAfterUpload(context.projectId, bucketRecord, context, fileRecord.id, fileRecord.url),
      size: Number(fileRecord.size),
      contentType: finalMimeType,
      // Clamped to the bucket, never OR'd with it. `isPublic || bucket.isPublic`
      // let a request body mark an object world-readable inside a private
      // bucket, which the serving path then honoured.
      isPublic: clampIsPublic(isPublic, (bucketRecord as any).accessPolicy),
    })
  } catch (error: any) {
    // The account's storage is the plan's limit (lib/services/storageQuota.ts).
    if (error instanceof QuotaExceededError) {
      return createErrorResponse(ErrorCodes.PLAN_LIMIT_EXCEEDED, error.message, 413)
    }

    // A refusal of the upload itself (lib/storage/upload-policy.ts) carries its
    // own status. This used to be recognised by words in the message, which
    // missed any refusal worded differently and would have mislabelled a real
    // failure that happened to contain "exceeds".
    if (isUploadRejected(error)) {
      return createErrorResponse(uploadRefusalCode(error), error.message, error.status, { reason: error.code })
    }

    console.error('Storage upload error:', error)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to upload file', 500)
  }
}

export const POST = recordedV1(handlePOST)
