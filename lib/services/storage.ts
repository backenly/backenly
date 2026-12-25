import { prisma } from '@/lib/db'
import { uploaderOf, type UploaderRecord } from '@/lib/storage/uploader'
import { promises as fs } from 'fs'
import path from 'path'
import crypto from 'crypto'
import { S3StorageService } from './s3Storage'
import { clampIsPublic, policyAllowsPublic } from '@/lib/storage/access-policy'
import { requireStorageSecret } from '@/lib/auth/jwt-secret'
import { StorageUnavailableError } from '@/lib/storage/errors'
import { signExportToken } from '@/lib/storage/export-token'
import { getProjectQuota } from '@/lib/services/storageQuota'
import { UploadRejectedError, assertFileSize } from '@/lib/storage/upload-policy'
import { assertBucketAccepts, rulesOf, type FileRuleColumns, type FileRulesView } from '@/lib/storage/file-rules'
import { checksumOf, fileExistsError, lockObjectName, mustNotOverwrite, nameHeld } from '@/lib/storage/object-claims'
import { markStorageObjectDeleted, markStorageObjectRestored, recordStorageObject, removeStorageObject } from '@/lib/storage/object-metadata'
import { NEW_BUCKET_UPLOADS, uploadRuleOf, type UploadRule } from '@/lib/storage/upload-access'
import { STORED_FILES, isStoredFileRow, likePattern } from '@/lib/storage/file-listing'
import type { Prisma } from '@prisma/client'
import { nameWithSuffix } from '@/lib/storage/object-name'

/**
 * The thumbnail storage processing made for a file, or null. Processing writes
 * it beside the file as thumb_<name>.webp (lib/services/storageProcessing.ts)
 * and records that path in processingResult; the recorded path is used only
 * when it is exactly that one, so a stored value can never name another file.
 */
export function ownThumbnailPath(filePath: unknown, processingResult: unknown): string | null {
  const recorded = (processingResult as { thumbnailPath?: unknown } | null)?.thumbnailPath
  if (typeof recorded !== 'string' || typeof filePath !== 'string' || !filePath) return null
  const expected = path.join(path.dirname(filePath), `thumb_${path.basename(filePath, path.extname(filePath))}.webp`)
  return path.resolve(recorded) === path.resolve(expected) ? path.resolve(expected) : null
}

/** Bucket writes are governed changes (lib/changes/ledger.ts); one made inside another change joins it. */
const governed = async <T>(projectId: string, title: string, fn: () => Promise<T>) => (await import('@/lib/changes/ledger')).governedChange(projectId, title, fn)

/**
 * How one upload is stored. `exact`: the name exactly as given, refused
 * (409 FILE_EXISTS) when another file holds it, never renamed or replaced
 * (lib/storage/object-claims.ts). `checksumSha256`: the SHA-256 the client
 * declared (base64, as x-amz-checksum-sha256), checked against the bytes.
 */
export interface UploadOptions {
  isPublic?: boolean
  projectId: string
  uploadedBy?: string
  uploader?: UploaderRecord
  maxFilesPerBucket?: number
  exact?: boolean
  checksumSha256?: string | null
  /** The row that held the name while this upload was in flight (a multipart upload's tracking row): not another file. */
  claimedBy?: string
  /**
   * Which stored file this upload takes the place of, where the project's
   * policies were asked about it (lib/storage/sql-policies.ts): that one, or
   * none for null. Any other file holding the name by the time it is stored
   * refuses the upload (409 FILE_EXISTS), since nobody asked about that one.
   * Absent, the bucket's own overwrite rule decides, as it does for everyone else.
   */
  replaces?: string | null
  /** The size the caller was asked about, for an upload in parts: refused when the parts add up to another by the time they are put together. */
  expectedBytes?: bigint
}

/**
 * What a listing narrows a bucket's files to (lib/storage/file-listing.ts):
 * `search` a case-insensitive part of the name (the console's search box),
 * `prefix` the start of the name, exactly (a folder: `photos/`), `readable`
 * the reader's share of the bucket (readableFilesWhere). Rows that are no
 * stored file yet are never listed.
 */
export interface FileListFilter {
  search?: string
  prefix?: string
  readable?: Prisma.StorageFileWhereInput
}

export interface StorageService {
  // Bucket operations
  /**
   * A bucket made on purpose. `uploads` says who may upload into it
   * (lib/storage/upload-access.ts): only a service-role key unless asked for
   * signed_in. `rules` which files it takes (lib/storage/file-rules.ts): the
   * column defaults unless asked.
   */
  createBucket(name: string, projectId: string, isPublic?: boolean, uploads?: UploadRule, rules?: FileRuleColumns): Promise<{ id: string; name: string; isPublic: boolean; uploads: UploadRule }>
  listBuckets(projectId: string): Promise<Array<{ id: string; name: string; isPublic: boolean; accessPolicy: string; uploads: UploadRule; rules: FileRulesView; fileCount: number; totalSize: bigint }>>
  deleteBucket(bucketId: string, projectId: string): Promise<void>
  getBucket(bucketId: string, projectId: string): Promise<{ id: string; name: string; isPublic: boolean } | null>

  // File operations
  uploadFile(
    bucketId: string,
    file: { name: string; buffer: Buffer; mimeType?: string },
    options: UploadOptions
  ): Promise<{ id: string; name: string; path: string; url: string; size: bigint }>
  /**
   * Store a file from parts already on this disk, without holding it in
   * memory. Only the local driver has it; a caller checks before using it.
   */
  uploadFromChunks?(
    bucketId: string,
    chunkPaths: string[],
    file: { name: string; mimeType?: string },
    options: UploadOptions
  ): Promise<{ id: string; name: string; path: string; url: string; size: bigint }>
  listFiles(bucketId: string | undefined, projectId: string, options?: { limit?: number; offset?: number } & FileListFilter): Promise<Array<{
    id: string
    name: string
    size: bigint
    mimeType: string | null
    isPublic: boolean
    uploadedBy: string | null
    /** Who sent it (lib/storage/uploader.ts). Null when nothing was recorded. */
    uploader: UploaderRecord | null
    bucket: string
    createdAt: Date
    url: string
  }>>
  /**
   * How many active files match the same WHERE listFiles uses, so a console
   * page can say "N of M" instead of presenting one page as everything.
   * Counts the metadata DB, so it is identical across blob drivers.
   */
  countFiles(bucketId: string | undefined, projectId: string, filter?: string | FileListFilter): Promise<number>
  getFile(fileId: string, projectId: string): Promise<{ path: string; buffer: Buffer; mimeType: string | null; name: string } | null>
  getFileUrl(fileId: string, projectId: string, expiresIn?: number): Promise<string>
  /**
   * The same link, and when it stops working: null for one that does not
   * expire (a public file's address), else the moment its signature ends, as
   * the code that signs it knows it (a signed CDN's clamp, the credentials an
   * S3 link was signed with).
   */
  getFileLink(fileId: string, projectId: string, expiresIn?: number): Promise<{ url: string; expiresAt: Date | null }>
  /**
   * A time-limited link an administrator can hand to a script to take this
   * file out of the project, public or private, INCLUDING while the project is
   * paused. Only the admin-only export route may call this.
   */
  getExportUrl(fileId: string, projectId: string, ttlSeconds: number): Promise<string>
  deleteFile(fileId: string, projectId: string): Promise<void>
  deleteFiles(fileIds: string[], projectId: string): Promise<void>

  // Stats
  getBucketStats(bucketId: string, projectId: string): Promise<{ fileCount: number; totalSize: bigint }>
  getProjectStats(projectId: string): Promise<{ totalFiles: number; totalSize: bigint; buckets: Array<{ name: string; fileCount: number; size: bigint }> }>
}

// Local filesystem implementation
export class LocalStorageService implements StorageService {
  private storageDir: string

  constructor() {
    // Use a storage directory in the project root
    this.storageDir = process.env.STORAGE_DIR || path.join(process.cwd(), 'storage')
    this.ensureStorageDir()
  }

  private async ensureStorageDir() {
    try {
      await fs.mkdir(this.storageDir, { recursive: true })
    } catch (error) {
      console.error('Failed to create storage directory:', error)
    }
  }

  private safePathSegment(value: string): string {
    const safe = value.replace(/[^a-zA-Z0-9._-]/g, '_')
    if (!safe || safe === '.' || safe === '..') {
      throw new Error('Invalid storage path segment')
    }
    return safe
  }

  private getBucketDir(projectId: string, bucketName: string): string {
    return path.join(this.storageDir, this.safePathSegment(projectId), this.safePathSegment(bucketName))
  }

  private async ensureBucketDir(projectId: string, bucketName: string) {
    const bucketDir = this.getBucketDir(projectId, bucketName)
    await fs.mkdir(bucketDir, { recursive: true })
  }

  /** One change in the project's history, whoever asks (lib/changes/resources/storage.ts). */
  async createBucket(name: string, projectId: string, isPublic: boolean = false, uploads: UploadRule = NEW_BUCKET_UPLOADS, rules: FileRuleColumns = {}) {
    return governed(projectId, `Create bucket ${name}`, () => this.createBucketNow(name, projectId, isPublic, uploads, rules))
  }

  private async createBucketNow(name: string, projectId: string, isPublic: boolean, uploads: UploadRule, rules: FileRuleColumns) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    // Check if bucket already exists (scoped to project)
    const existing = await prisma.storageBucket.findFirst({
      where: { name, projectId },
    })

    if (existing) {
      throw new Error(`Bucket "${name}" already exists in this project`)
    }

    const bucket = await prisma.storageBucket.create({
      data: {
        name,
        projectId, // Required for tenant isolation
        isPublic,
        // The enforced field. Serving (mayRead), upload clamping and the
        // console all read accessPolicy; isPublic alone is a label. Deriving
        // it here keeps the two in agreement from birth.
        accessPolicy: isPublic ? 'public_read' : 'private',
        // Who may upload into it, stated rather than left to the column's default.
        uploadPolicy: uploads,
        // Which files it takes, when asked (lib/storage/file-rules.ts); the
        // column defaults otherwise.
        ...rules,
      },
    })

    // Create physical directory
    await this.ensureBucketDir(projectId, name)

    return {
      id: bucket.id,
      name: bucket.name,
      isPublic: bucket.isPublic,
      uploads: uploadRuleOf(bucket.uploadPolicy),
    }
  }

  async listBuckets(projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const buckets = await prisma.storageBucket.findMany({
      where: { projectId }, // Required - always scope to project
      include: {
        files: {
          // Soft-deleted files must not inflate the bucket's file count or
          // size — listFiles() already excludes them, so the counts shown in
          // the dashboard would otherwise disagree with the file list. Nor
          // must an upload still in flight (lib/storage/file-listing.ts).
          where: { deletedAt: null, AND: [STORED_FILES] },
          select: {
            size: true,
          },
        },
      },
    })

    return buckets.map((bucket) => ({
      id: bucket.id,
      name: bucket.name,
      isPublic: bucket.isPublic,
      // The enforced visibility. isPublic is a label; readers deciding what to
      // DISPLAY or PROMISE must use this.
      accessPolicy: bucket.accessPolicy,
      // Who may upload into it (lib/storage/upload-access.ts).
      uploads: uploadRuleOf(bucket.uploadPolicy),
      // Which files it takes (lib/storage/file-rules.ts).
      rules: rulesOf(bucket),
      fileCount: bucket.files.length,
      totalSize: bucket.files.reduce((sum, file) => sum + file.size, BigInt(0)), // Keep as BigInt
    }))
  }

  /** One change, files and all, so the history knows what the bucket held when it went. */
  async deleteBucket(bucketId: string, projectId: string) {
    const row = await prisma.storageBucket.findUnique({ where: { id: bucketId }, select: { name: true } })
    return governed(projectId, `Delete bucket ${row?.name ?? bucketId}`, () => this.deleteBucketNow(bucketId, projectId))
  }

  private async deleteBucketNow(bucketId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const bucket = await prisma.storageBucket.findUnique({
      where: { id: bucketId },
      include: { files: true },
    })

    if (!bucket) {
      throw new Error('Bucket not found')
    }

    // Validate tenant ownership
    if (bucket.projectId !== projectId) {
      throw new Error('Bucket does not belong to this project')
    }

    // Delete all files first
    for (const file of bucket.files) {
      await this.deleteFile(file.id, projectId)
    }

    // Delete bucket from database
    // history: governed by deleteBucket
    await prisma.storageBucket.delete({
      where: { id: bucketId },
    })

    // Delete physical directory
    const bucketDir = this.getBucketDir(projectId, bucket.name)
    try {
      await fs.rmdir(bucketDir, { recursive: true })
    } catch (error) {
      console.error(`Failed to delete bucket directory ${bucketDir}:`, error)
    }
  }

  async getBucket(bucketId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const bucket = await prisma.storageBucket.findUnique({
      where: { id: bucketId },
    })

    if (!bucket) return null

    // Validate tenant ownership
    if (bucket.projectId !== projectId) {
      throw new Error('Bucket does not belong to this project')
    }

    return {
      id: bucket.id,
      name: bucket.name,
      isPublic: bucket.isPublic,
    }
  }

  async uploadFile(
    bucketId: string,
    file: { name: string; buffer: Buffer; mimeType?: string },
    options: UploadOptions
  ) {
    const fileSize = BigInt(file.buffer.length)
    const checksumSha256 = checksumOf(file.buffer, options.checksumSha256)
    return this.executeUpload(
      bucketId,
      file,
      fileSize,
      { ...options, checksumSha256 },
      (fileSize, bucket) => assertFileSize(fileSize, { bucketMaxBytes: bucket.maxFileSizeBytes }),
      async (destinationFilePath) => {
        await fs.writeFile(destinationFilePath, file.buffer)
      }
    )
  }

  /**
   * Upload a complete file assembled from uploaded multipart chunks.
   * Streams parts sequentially into a temporary file on disk, avoiding loading large files into memory.
   * Enforces the bucket's max file size and MAX_ASSEMBLED_BYTES (bypassing the 100 MB single-upload limit).
   */
  async uploadFromChunks(
    bucketId: string,
    chunkPaths: string[],
    file: { name: string; mimeType?: string },
    options: UploadOptions
  ) {
    // Measure actual file size on disk across all uploaded chunks
    let totalBytes = BigInt(0)
    for (const chunkPath of chunkPaths) {
      const st = await fs.stat(chunkPath)
      totalBytes += BigInt(st.size)
    }
    const changed = () =>
      new UploadRejectedError('PARTS_CHANGED', 'A part was sent again while the file was being put together, so nothing was stored. Start the upload again.')
    if (options.expectedBytes !== undefined && totalBytes !== options.expectedBytes) throw changed()

    const maxAssembledBytes = BigInt(
      process.env.STORAGE_SIGNED_MAX_BYTES || String(2 * 1024 * 1024 * 1024)
    )

    return this.executeUpload(
      bucketId,
      file,
      totalBytes,
      // No checksum: the parts are streamed together, never held whole.
      { ...options, checksumSha256: null },
      // Size check callback: enforces MAX_ASSEMBLED_BYTES and bucket limit, bypassing 100 MB buffered limit
      (size, bucket) => {
        if (size > maxAssembledBytes) {
          const limitGB = (Number(maxAssembledBytes) / (1024 ** 3)).toFixed(1)
          throw new UploadRejectedError('FILE_TOO_LARGE', `File exceeds ${limitGB} GB limit`)
        }
        if (bucket.maxFileSizeBytes && size > bucket.maxFileSizeBytes) {
          const mb = (b: bigint) => (Number(b) / (1024 * 1024)).toFixed(2)
          throw new UploadRejectedError(
            'FILE_TOO_LARGE',
            `File size (${mb(size)}MB) exceeds bucket's maximum allowed size (${mb(bucket.maxFileSizeBytes)}MB)`
          )
        }
      },
      // Byte writing callback: streams chunks into temporary file in bucket directory, then renames into place
      async (destinationFilePath, bucketDir, uniqueName) => {
        const tempPath = path.join(bucketDir, `.tmp_${uniqueName}`)
        try {
          const { createReadStream, createWriteStream } = await import('fs')
          const { pipeline } = await import('stream/promises')
          for (const chunkPath of chunkPaths) {
            await pipeline(
              createReadStream(chunkPath),
              createWriteStream(tempPath, { flags: 'a' })
            )
          }
          if (options.expectedBytes !== undefined && BigInt((await fs.stat(tempPath)).size) !== totalBytes) throw changed()
          await fs.rename(tempPath, destinationFilePath)
        } catch (err) {
          await fs.unlink(tempPath).catch(() => {})
          throw err
        }
      }
    )
  }

  /**
   * Shared upload execution pipeline for both single-buffer and multipart chunk uploads.
   * Enforces tenant isolation, bucket upload policies, quota, max files per bucket,
   * overwrite strategies, and atomic database persistence with access-policy clamping.
   */
  private async executeUpload(
    bucketId: string,
    file: { name: string; mimeType?: string },
    fileSize: bigint,
    options: UploadOptions,
    assertCeiling: (size: bigint, bucket: any) => void,
    writeBytes: (destinationFilePath: string, bucketDir: string, uniqueName: string) => Promise<void>
  ) {
    if (!options.projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const bucket = await prisma.storageBucket.findUnique({
      where: { id: bucketId },
      select: {
        id: true,
        name: true,
        projectId: true,
        isPublic: true,
        accessPolicy: true,
        allowedMimeTypes: true,
        allowedExtensions: true,
        blockExecutables: true,
        maxFileSizeBytes: true,
        overwriteStrategy: true,
        uploadPolicy: true,
      },
    })

    if (!bucket) {
      throw new UploadRejectedError('BUCKET_NOT_FOUND', 'Bucket not found')
    }

    // Validate tenant ownership
    if (bucket.projectId !== options.projectId) {
      throw new UploadRejectedError('BUCKET_NOT_IN_PROJECT', 'Bucket does not belong to this project')
    }

    // Type, extension and spoofing checks (lib/storage/upload-policy.ts, shared with the S3 driver)
    assertBucketAccepts(bucket, file)

    // ============ P0: STORAGE QUOTA VALIDATION ============
    const project = await prisma.project.findUnique({
      where: { id: options.projectId },
      select: {
        maxFilesPerBucket: true,
      },
    })

    if (!project) {
      throw new UploadRejectedError('PROJECT_NOT_FOUND', 'Project not found')
    }

    assertCeiling(fileSize, bucket)

    // Check the account's pooled storage against the owner's plan (storageQuota.ts owns it)
    const quota = await getProjectQuota(options.projectId, BigInt(fileSize))
    if (quota.used + fileSize > quota.limit) {
      const limitGB = Number(quota.limit) / (1024 * 1024 * 1024)
      const usedGB = Number(quota.used) / (1024 * 1024 * 1024)
      const availableGB = Number(quota.available) / (1024 * 1024 * 1024)
      throw new UploadRejectedError(
        'STORAGE_QUOTA_EXCEEDED',
        `Storage quota exceeded. Used: ${usedGB.toFixed(2)}GB / ${limitGB.toFixed(2)}GB. ` +
        `Available: ${availableGB.toFixed(2)}GB. Please upgrade your plan or delete unused files.`
      )
    }

    // Check files per bucket limit (only count active files, not soft-deleted).
    // Project.maxFilesPerBucket (default 1000) is NOT consulted when left at its
    // legacy column default, which nothing sets. Like Project.storageLimit and
    // Project.maxFileSize before it, file storage is governed by the owner's plan
    // (byte quota), not an unadvertised file-count ceiling. If an explicit limit
    // is configured, exceeding it rejects with a limit error (413), never 500 (#592).
    const effectiveLimit =
      options.maxFilesPerBucket !== undefined
        ? options.maxFilesPerBucket
        : project.maxFilesPerBucket !== 1000
          ? project.maxFilesPerBucket
          : undefined

    if (effectiveLimit !== undefined) {
      const filesInBucket = await prisma.storageFile.count({
        where: {
          bucketId,
          deletedAt: null, // Only count active files
        },
      })

      if (filesInBucket >= effectiveLimit) {
        throw new UploadRejectedError(
          'STORAGE_QUOTA_EXCEEDED',
          `Bucket has reached maximum file limit (${effectiveLimit} files). ` +
          `Please delete unused files or create a new bucket.`
        )
      }
    }
    // ======================================================

    // ============ P1: OVERWRITE STRATEGY HANDLING ============
    // Check if file with same name already exists (active files only)
    const settled = options.replaces !== undefined
    const existingFile = options.replaces === null ? null : await prisma.storageFile.findFirst({
      where: {
        bucketId,
        name: file.name,
        deletedAt: null, // Ignore soft-deleted files
        ...(options.replaces
          ? { id: options.replaces }
          // This upload's own tracking row is not another file.
          : options.claimedBy ? { NOT: { id: options.claimedBy } } : {}),
      },
    })

    let finalFileName = file.name
    let version = 1
    const originalName = file.name

    // An exact upload, or a bucket that refuses overwrites, never takes a
    // name another file holds (lib/storage/object-claims.ts): refused here,
    // and again under the name's lock when the row is written.
    const noOverwrite = mustNotOverwrite(bucket, options.exact === true)
    if (existingFile && noOverwrite) throw fileExistsError(file.name)

    if (existingFile) {
      const strategy = bucket.overwriteStrategy

      switch (strategy) {
        case 'deny':
          throw fileExistsError(file.name)

        case 'replace':
          // Soft delete the existing file (we'll handle this in transaction)
          break

        case 'version': {
          // Increment version number. The name keeps its folders
          // (lib/storage/object-name.ts): path.basename dropped them, so
          // `qa/x/doc.pdf` became `doc_v2.pdf` in the bucket's root.
          version = existingFile.version + 1
          finalFileName = nameWithSuffix(file.name, `_v${version}`)
          break
        }

        case 'auto_rename':
        default: {
          // Auto-rename with counter, the folders kept.
          let counter = 1
          
          // Find next available name
          while (true) {
            const candidateName = nameWithSuffix(file.name, `_${counter}`)
            const exists = await prisma.storageFile.findFirst({
              where: {
                bucketId,
                name: candidateName,
                deletedAt: null,
              },
            })
            
            if (!exists) {
              finalFileName = candidateName
              break
            }
            counter++
          }
          break
        }
      }
    }
    // =========================================================

    // Generate unique storage path (always unique for physical storage)
    const ext = path.extname(finalFileName)
    const baseName = path.basename(finalFileName, ext)
    const uniqueName = `${baseName}-${crypto.randomBytes(8).toString('hex')}${ext}`
    const bucketDir = this.getBucketDir(options.projectId, bucket.name)
    const filePath = path.join(bucketDir, uniqueName)

    // Ensure bucket directory exists
    await this.ensureBucketDir(options.projectId, bucket.name)

    // Write file to disk
    await writeBytes(filePath, bucketDir, uniqueName)

    // Create database record and update project storage usage
    let storageFile: Awaited<ReturnType<typeof prisma.storageFile.create>>
    try {
    storageFile = await prisma.$transaction(async (tx) => {
      // The name is claimed under its lock: of two uploads racing for it, one
      // writes its row and the other is refused.
      if (noOverwrite || settled) {
        await lockObjectName(tx, bucketId, finalFileName)
        if (await nameHeld(tx, bucketId, finalFileName, options.claimedBy, existingFile?.id)) throw fileExistsError(finalFileName)
      }
      // If strategy is 'replace', soft delete the existing file
      if (existingFile && bucket.overwriteStrategy === 'replace' && !noOverwrite) {
        await tx.storageFile.update({
          where: { id: existingFile.id },
          data: {
            deletedAt: new Date(),
            deletedBy: options?.uploadedBy || null,
          },
        })

        // Decrement project storage usage for replaced file
        await tx.project.update({
          where: { id: options.projectId },
          data: {
            storageUsed: {
              decrement: existingFile.size,
            },
          },
        })
      }

      // Derive isPublic from the bucket's access policy, CLAMPED to it.
      //
      // This used to be `options?.isPublic ?? (policy is public-ish)`, which let
      // a caller-supplied `true` override a `private` bucket. Combined with the
      // serving path reading this column, that was a write-time policy bypass:
      // an API-key holder could put a world-readable object into a private
      // bucket. `clampIsPublic` makes the bucket the ceiling here as well as at
      // read time, so the two layers agree rather than one quietly cleaning up
      // after the other.
      const accessPolicy = (bucket as any).accessPolicy as string | undefined
      const isPublicFile = clampIsPublic(options?.isPublic, accessPolicy ?? (bucket.isPublic ? 'public_read' : 'private'))

      // Create file record
      const storageFile = await tx.storageFile.create({
        data: {
          bucketId,
          name: finalFileName,
          originalName,
          version,
          path: filePath,
          size: fileSize,
          mimeType: file.mimeType || null,
          isPublic: isPublicFile,
          projectId: options.projectId, // Required - use validated projectId
          uploadedBy: options?.uploadedBy || null,
          metadata: {
            ...(options?.uploader ? { uploader: { ...options.uploader } } : {}),
            ...(options.checksumSha256 ? { checksumSha256: options.checksumSha256 } : {}),
            ...(options.exact ? { exact: true } : {}),
          },
          processingStatus: 'pending', // Will be updated by storageProcessing hook (#77)
        },
      })

      // Update project storage used counter
      await tx.project.update({
        where: { id: options.projectId },
        data: {
          storageUsed: {
            increment: fileSize,
          },
        },
      })

      return storageFile
    })
    } catch (error) {
      // Refused, or failed, after the bytes were written: they are no file's.
      await fs.unlink(filePath).catch(() => {})
      throw error
    }

    // Its record in the project's own database, for a customer-managed project
    // (lib/storage/object-metadata.ts), before the upload reports success.
    if (existingFile && bucket.overwriteStrategy === 'replace' && !noOverwrite) {
      await markStorageObjectDeleted(options.projectId, existingFile.id)
    }
    await recordStorageObject(options.projectId, {
      id: storageFile.id,
      bucketId,
      bucketName: bucket.name,
      path: finalFileName,
      size: storageFile.size,
      mimeType: storageFile.mimeType,
      checksumSha256: options.checksumSha256 ?? null,
      version: storageFile.version,
      uploadedBy: storageFile.uploadedBy,
      createdAt: storageFile.createdAt,
    })

    // Trigger post-upload file processing (#77) — non-blocking, runs in background
    if (file.mimeType) {
      import('@/lib/services/storageProcessing').then(({ scheduleFileProcessing }) => {
        scheduleFileProcessing(storageFile.id, filePath, file.mimeType!)
      }).catch(() => {})
    }

    // Local driver: the canonical URL is always the local download endpoint,
    // keyed by file id — identical to what listFiles() / getFileUrl() emit and
    // what /api/storage/files/{id}/download resolves.
    //
    // We deliberately do NOT route through cdnService here: on the local driver
    // its fallback produced a *fileName*-keyed URL, which the download route
    // (which matches by id) could never resolve — every file was undownloadable
    // immediately after upload. cdnService stays the URL source for the S3
    // driver only.
    const baseUrl = process.env.STORAGE_BASE_URL || '/api/storage/files'
    const url = storageFile.isPublic
      ? `${baseUrl}/${storageFile.id}/download`
      : `${baseUrl}/${storageFile.id}/download?token=${await this.generateAccessToken(storageFile.id)}`

    return {
      id: storageFile.id,
      name: storageFile.name,
      path: storageFile.path,
      url,
      size: storageFile.size,
    }
  }

  async listFiles(bucketId: string | undefined, projectId: string, options?: { limit?: number; offset?: number } & FileListFilter) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const where = this.filesWhere(bucketId, projectId, options ?? {})

    const files = await prisma.storageFile.findMany({
      where,
      include: {
        bucket: {
          select: {
            name: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 100,
      skip: options?.offset || 0,
    })

    const baseUrl = process.env.STORAGE_BASE_URL || '/api/storage/files'

    return files.map((file) => ({
      id: file.id,
      name: file.name,
      size: file.size, // Keep as BigInt
      mimeType: file.mimeType,
      isPublic: file.isPublic,
      uploadedBy: file.uploadedBy ?? null,
      uploader: uploaderOf(file),
      bucket: file.bucket.name,
      createdAt: file.createdAt,
      url: file.isPublic
        ? `${baseUrl}/${file.id}/download`
        : `${baseUrl}/${file.id}/download?token=${this.generateAccessTokenSync(file.id)}`,
    }))
  }

  /**
   * How many active files match — the same WHERE as listFiles, so the
   * console can say "N of M loaded" instead of presenting one page as the
   * whole project.
   */
  async countFiles(bucketId: string | undefined, projectId: string, filter?: string | FileListFilter): Promise<number> {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }
    const where = this.filesWhere(bucketId, projectId, typeof filter === 'string' ? { search: filter } : filter ?? {})
    return prisma.storageFile.count({ where })
  }

  /**
   * The rows a listing reads and counts: the project's (and bucket's) stored
   * files, narrowed as asked (lib/storage/file-listing.ts). Active files only,
   * never an upload still in flight.
   */
  private filesWhere(bucketId: string | undefined, projectId: string, filter: FileListFilter): Prisma.StorageFileWhereInput {
    const and: Prisma.StorageFileWhereInput[] = [STORED_FILES]
    if (filter.search) and.push({ name: { contains: likePattern(filter.search), mode: 'insensitive' } })
    if (filter.prefix) and.push({ name: { startsWith: likePattern(filter.prefix) } })
    if (filter.readable) and.push(filter.readable)
    return { projectId, deletedAt: null, ...(bucketId ? { bucketId } : {}), AND: and }
  }

  async getFile(fileId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
    })

    if (!file) return null

    // P1: Check if file is soft-deleted
    if (file.deletedAt) {
      return null // Treat soft-deleted files as not found
    }

    // Validate tenant ownership
    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    try {
      const buffer = await fs.readFile(file.path)
      return {
        path: file.path,
        buffer,
        mimeType: file.mimeType,
        name: file.name,
      }
    } catch (error) {
      // NOT `return null`. The metadata row exists, so this is a storage fault,
      // and the caller renders null as `404 File not found` - a definite claim
      // that the object does not exist, made while the only thing known is that
      // its bytes could not be read. See lib/storage/errors.ts.
      console.error(`Failed to read file ${file.path}:`, error)
      throw new StorageUnavailableError(
        `the bytes for file ${fileId} could not be read from local storage`,
        error,
      )
    }
  }

  async getFileUrl(fileId: string, projectId: string, expiresIn?: number): Promise<string> {
    return (await this.getFileLink(fileId, projectId, expiresIn)).url
  }

  /** A link to the file and when it stops working (null: never), from the code that signs it. */
  async getFileLink(fileId: string, projectId: string, expiresIn?: number): Promise<{ url: string; expiresAt: Date | null }> {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
      include: { bucket: { select: { accessPolicy: true } } },
    })

    if (!file) {
      throw new Error('File not found')
    }

    // P1: Check if file is soft-deleted
    if (file.deletedAt) {
      throw new Error('File not found') // Treat soft-deleted files as not found
    }

    // Validate tenant ownership
    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    const baseUrl = process.env.STORAGE_BASE_URL || '/api/storage/files'
    // Public only when the bucket's CURRENT policy permits public objects AND
    // the file is marked public, the rule the download route enforces
    // (mayRead). The file's own flag outlives a policy change: a bucket
    // tightened to private keeps isPublic=true on its files, and a token-less
    // URL for one of them is a link the download route refuses.
    if (policyAllowsPublic(file.bucket.accessPolicy) && file.isPublic) {
      return { url: `${baseUrl}/${fileId}/download`, expiresAt: null }
    }

    // For private files, generate a signed URL. The token starts with the
    // moment it expires (`<expires ms>:<hmac>`).
    const token = await this.generateAccessToken(fileId, expiresIn)
    return { url: `${baseUrl}/${fileId}/download?token=${token}`, expiresAt: new Date(Number(token.split(':')[0])) }
  }

  /**
   * Always a signed export link, even for a public file: the bare public route
   * is refused while the project is paused, and an export has to work then.
   */
  async getExportUrl(fileId: string, projectId: string, ttlSeconds: number): Promise<string> {
    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
      select: { projectId: true, deletedAt: true },
    })
    if (!file || file.deletedAt) throw new Error('File not found')
    if (file.projectId !== projectId) throw new Error('File does not belong to this project')

    const baseUrl = process.env.STORAGE_BASE_URL || '/api/storage/files'
    const token = signExportToken(fileId, ttlSeconds, requireStorageSecret('sign an export link'))
    return `${baseUrl}/${fileId}/download?token=${encodeURIComponent(token)}`
  }

  async deleteFile(fileId: string, projectId: string, deletedBy?: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
    })

    if (!file) {
      throw new Error('File not found')
    }

    // Validate tenant ownership
    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // P1: SOFT DELETE - Mark as deleted instead of removing immediately
    await prisma.$transaction(async (tx) => {
      // Update file record with soft delete timestamp
      await tx.storageFile.update({
        where: { id: fileId },
        data: {
          deletedAt: new Date(),
          deletedBy: deletedBy || null,
        },
      })

      // Decrement project storage usage (freed up for new uploads), only for stored files
      if (isStoredFileRow(file.metadata)) {
        await tx.project.update({
          where: { id: projectId },
          data: {
            storageUsed: {
              decrement: file.size,
            },
          },
        })
      }
    })

    await markStorageObjectDeleted(projectId, fileId)

    // Note: Physical file deletion happens via background cleanup job
    // Files stay on disk for X days (configurable) for safety/recovery
  }

  async deleteFiles(fileIds: string[], projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    await Promise.all(fileIds.map((id) => this.deleteFile(id, projectId)))
  }

  async getBucketStats(bucketId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    // First validate bucket belongs to project
    const bucket = await prisma.storageBucket.findUnique({
      where: { id: bucketId },
      select: { projectId: true },
    })

    if (!bucket) {
      throw new Error('Bucket not found')
    }

    if (bucket.projectId !== projectId) {
      throw new Error('Bucket does not belong to this project')
    }

    const files = await prisma.storageFile.findMany({
      where: { bucketId, projectId, deletedAt: null, AND: [STORED_FILES] }, // Scope to project, stored files only
      select: { size: true },
    })

    return {
      fileCount: files.length,
      totalSize: files.reduce((sum, file) => sum + file.size, BigInt(0)), // Keep as BigInt
    }
  }

  async getProjectStats(projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const where = { projectId } // Required - always scope to project

    const [files, buckets] = await Promise.all([
      prisma.storageFile.findMany({
        // Active files only — soft-deleted files no longer count toward usage
        // (project.storageUsed is decremented on delete, so including them here
        // made the dashboard's "storage used" disagree with the real counter).
        where: { projectId, deletedAt: null, AND: [STORED_FILES] },
        select: {
          size: true,
          bucketId: true,
          bucket: {
            select: { name: true },
          },
        },
      }),
      prisma.storageBucket.findMany({
        where,
        include: {
          files: {
            where: { deletedAt: null, AND: [STORED_FILES] },
            select: { size: true },
          },
        },
      }),
    ])

    const totalSize = files.reduce((sum, file) => sum + file.size, BigInt(0))

    const bucketStats = buckets.map((bucket) => ({
      name: bucket.name,
      fileCount: bucket.files.length,
      size: bucket.files.reduce((sum, file) => sum + file.size, BigInt(0)),
    }))

    return {
      totalFiles: files.length,
      totalSize, // Keep as BigInt
      buckets: bucketStats, // Keep sizes as BigInt
    }
  }

  private async generateAccessToken(fileId: string, expiresIn?: number): Promise<string> {
    // Simple token generation (in production, use JWT or similar)
    const secret = requireStorageSecret('sign a storage access token')
    const expires = expiresIn ? Date.now() + expiresIn * 1000 : Date.now() + 3600000 // 1 hour default
    const data = `${fileId}:${expires}`
    const token = crypto.createHmac('sha256', secret).update(data).digest('hex')
    return `${expires}:${token}`
  }

  private generateAccessTokenSync(fileId: string, expiresIn?: number): string {
    const secret = requireStorageSecret('sign a storage access token')
    const expires = expiresIn ? Date.now() + expiresIn * 1000 : Date.now() + 3600000
    const data = `${fileId}:${expires}`
    const token = crypto.createHmac('sha256', secret).update(data).digest('hex')
    return `${expires}:${token}`
  }

  // ============ P1: PERMANENT DELETE & CLEANUP METHODS ============
  
  /**
   * Permanently delete a file (physical + database)
   * Use this for admin cleanup or background jobs only
   */
  async permanentlyDeleteFile(fileId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
    })

    if (!file) {
      throw new Error('File not found')
    }

    // Validate tenant ownership
    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // Delete physical file from disk
    try {
      await fs.unlink(file.path)
    } catch (error) {
      console.error(`Failed to delete physical file ${file.path}:`, error)
      // Continue with database deletion even if file is missing
    }

    // Delete associated thumbnail if one was generated (#595)
    const thumbnailPath = ownThumbnailPath(file.path, file.processingResult)
    if (thumbnailPath) {
      try {
        await fs.unlink(thumbnailPath)
      } catch (error) {
        // Non-fatal if thumbnail file is missing or already cleaned up
      }
    }

    // Delete database record (no storage counter update if already soft-deleted)
    await prisma.storageFile.delete({
      where: { id: fileId },
    })
    await removeStorageObject(projectId, fileId)
  }

  /**
   * Background cleanup job: Permanently delete soft-deleted files older than X days
   * Call this from a cron job or scheduled task
   */
  async cleanupDeletedFiles(daysOld: number = 30) {
    const cutoffDate = new Date()
    cutoffDate.setDate(cutoffDate.getDate() - daysOld)

    console.log(`[Storage Cleanup] Looking for soft-deleted files older than ${daysOld} days (before ${cutoffDate.toISOString()})...`)

    // Find soft-deleted files older than cutoff date
    const filesToDelete = await prisma.storageFile.findMany({
      where: {
        deletedAt: {
          not: null,
          lt: cutoffDate,
        },
      },
      select: {
        id: true,
        path: true,
        projectId: true,
        name: true,
        deletedAt: true,
        processingResult: true,
      },
    })

    console.log(`[Storage Cleanup] Found ${filesToDelete.length} files to permanently delete`)

    let successCount = 0
    let errorCount = 0

    for (const file of filesToDelete) {
      try {
        // Delete physical file
        try {
          await fs.unlink(file.path)
        } catch (error) {
          console.warn(`[Storage Cleanup] Physical file already deleted: ${file.path}`)
        }

        // Delete associated thumbnail if one was generated (#595)
        const thumbnailPath = ownThumbnailPath(file.path, file.processingResult)
        if (thumbnailPath) {
          try {
            await fs.unlink(thumbnailPath)
          } catch (error) {
            // Non-fatal if thumbnail is already deleted
          }
        }

        // Delete database record
        await prisma.storageFile.delete({
          where: { id: file.id },
        })
        await removeStorageObject(file.projectId, file.id)

        successCount++
        console.log(`[Storage Cleanup] Permanently deleted: ${file.name} (deleted on ${file.deletedAt?.toISOString()})`)
      } catch (error) {
        errorCount++
        console.error(`[Storage Cleanup] Failed to delete file ${file.id}:`, error)
      }
    }

    console.log(`[Storage Cleanup] Complete. Success: ${successCount}, Errors: ${errorCount}`)

    return {
      totalProcessed: filesToDelete.length,
      successCount,
      errorCount,
    }
  }

  /**
   * Restore a soft-deleted file
   * Useful for "undo delete" feature
   */
  async restoreFile(fileId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
    })

    if (!file) {
      throw new Error('File not found')
    }

    if (!file.deletedAt) {
      throw new Error('File is not deleted')
    }

    // Validate tenant ownership
    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // A file that was never to be written over does not come back over one
    // that took its name meanwhile (lib/storage/object-claims.ts).
    const bucketOf = await prisma.storageBucket.findUnique({ where: { id: file.bucketId }, select: { overwriteStrategy: true, uploadPolicy: true } })
    const exact = (file.metadata as { exact?: unknown } | null)?.exact === true
    const guarded = mustNotOverwrite(bucketOf ?? { uploadPolicy: null }, exact)

    // Restore file and increment storage counter
    await prisma.$transaction(async (tx) => {
      if (guarded) {
        await lockObjectName(tx, file.bucketId, file.name)
        if (await nameHeld(tx, file.bucketId, file.name, file.id)) throw fileExistsError(file.name)
      }
      await tx.storageFile.update({
        where: { id: fileId },
        data: {
          deletedAt: null,
          deletedBy: null,
        },
      })

      // Re-add to project storage usage
      await tx.project.update({
        where: { id: projectId },
        data: {
          storageUsed: {
            increment: file.size,
          },
        },
      })
    })
    await markStorageObjectRestored(projectId, fileId)

    return { success: true }
  }
  // ================================================================
}

// ============================================================================
// STORAGE DRIVER CONFIGURATION
// ============================================================================

/**
 * Initialize storage service based on STORAGE_DRIVER environment variable
 * 
 * Supported drivers:
 *   - 'local' (default): LocalStorageService - stores files on server disk
 *   - 's3': S3StorageService - stores files in S3-compatible object storage
 * 
 * For S3, also set:
 *   - STORAGE_S3_ENDPOINT
 *   - STORAGE_S3_REGION
 *   - STORAGE_S3_BUCKET
 *   - STORAGE_S3_ACCESS_KEY
 *   - STORAGE_S3_SECRET_KEY
 *   - STORAGE_S3_PUBLIC_URL (optional)
 */
function initializeStorageService(): StorageService {
  const driver = process.env.STORAGE_DRIVER || 'local'

  console.log(`[Storage] Initializing storage driver: ${driver}`)

  switch (driver) {
    case 's3': {
      return new S3StorageService()
    }

    case 'local':
    default:
      return new LocalStorageService()
  }
}

// Export singleton instance
export const storageService: StorageService = initializeStorageService()
