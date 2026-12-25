/**
 * S3-Compatible Storage Service
 * 
 * Production-grade storage implementation using S3-compatible object storage.
 * Works with: AWS S3, Cloudflare R2, MinIO, Backblaze B2, Google Cloud Storage (S3 compat mode)
 * 
 * Environment Variables:
 *   STORAGE_S3_BUCKET     - Bucket name (required)
 *   STORAGE_S3_REGION     - Region. Required when no endpoint is set, because
 *                           nothing can derive it then (native AWS).
 *   STORAGE_S3_ENDPOINT   - Optional. Set for an S3-COMPATIBLE provider
 *                           (Backblaze, R2, MinIO). LEAVE UNSET for native AWS.
 *   STORAGE_S3_ACCESS_KEY - Optional. Set BOTH key and secret for static
 *   STORAGE_S3_SECRET_KEY   credentials, or NEITHER to use the AWS default
 *                           provider chain (ECS Task Role, instance profile,
 *                           SSO). Exactly one of the two is refused.
 *   STORAGE_S3_PUBLIC_URL - Optional legacy provider public host. Only
 *                           interpreted alongside STORAGE_S3_ENDPOINT.
 *   STORAGE_CDN_URL       - Optional explicit CDN base for public files.
 *
 * With neither public URL configured, public files are served through the
 * application's own /api/storage/files/{id}/download route and everything else
 * through presigned GETs — which is what lets the bucket stay private.
 */

import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { UploadRejectedError, assertFileSize } from '@/lib/storage/upload-policy'
import { assertBucketAccepts, rulesOf, type FileRuleColumns } from '@/lib/storage/file-rules'
import { cacheControlFor, clampIsPublic, policyAllowsPublic } from '@/lib/storage/access-policy'
import { uploaderOf, type UploaderRecord } from '@/lib/storage/uploader'
import { NEW_BUCKET_UPLOADS, uploadRuleOf, type UploadRule } from '@/lib/storage/upload-access'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { prisma } from '@/lib/db'
import crypto from 'crypto'
import type { FileListFilter, StorageService, UploadOptions } from './storage'
import type { Prisma } from '@prisma/client'
import { STORED_FILES, isStoredFileRow, likePattern } from '@/lib/storage/file-listing'
import { checksumOf, fileExistsError, lockObjectName, mustNotOverwrite, nameHeld } from '@/lib/storage/object-claims'
import { markStorageObjectDeleted, markStorageObjectRestored, recordStorageObject, removeStorageObject } from '@/lib/storage/object-metadata'
import { generateUniqueStoragePath, enforceStorageQuota as enforceStorageLifecycleQuota, generatePresignedUrlExpiry } from '@/lib/storage/storage-lifecycle'
import { enforceStorageQuota as enforceStorageBillingQuota } from './quota-enforcement'
import { getS3Client, getS3Config, s3ConfigurationProblem, checkS3Configuration, s3LocationFor, type S3Location } from './s3-config'
import { projectRegion } from '@/lib/data-plane/regional'
import { StorageUnavailableError } from '@/lib/storage/errors'
import { projectRestriction } from '@/lib/usage/restrictions'
import { signCdnLink, signedCdnConfig } from '@/lib/storage/cdn'
import { fileIdsNamed, forgetFileNames, keepFileNames, storedFileName, withFileName, withFileNames } from '@/lib/storage/file-names'
import { metadataName } from '@/lib/storage/name-headers'
import { nameWithSuffix } from '@/lib/storage/object-name'

/** When the credentials an S3 client signs with expire; null for credentials that do not. */
async function credentialsExpiry(client: S3Client): Promise<Date | null> {
  try {
    const provider = (client.config as { credentials?: unknown }).credentials
    if (typeof provider !== 'function') return null
    const identity = (await provider()) as { expiration?: unknown } | undefined
    return identity?.expiration instanceof Date ? identity.expiration : null
  } catch {
    return null
  }
}

/** Bucket writes are governed changes (lib/changes/ledger.ts); one made inside another change joins it. */
const governed = async <T>(projectId: string, title: string, fn: () => Promise<T>) => (await import('@/lib/changes/ledger')).governedChange(projectId, title, fn)

export class S3StorageService implements StorageService {
  private s3Client: S3Client
  private bucket: string
  private publicUrl?: string

  constructor() {
    // Single source of truth for S3 config (see lib/services/s3-config.ts).
    // Region is derived from the endpoint so a mis-set STORAGE_S3_REGION can
    // never break Backblaze/AWS signing again.
    const cfg = getS3Config()
    this.bucket = cfg.bucket
    this.publicUrl = cfg.publicUrl

    // Refuse an INCOHERENT configuration, not merely one that omits an endpoint
    // or static keys. Requiring those two made this constructor throw outright
    // on native AWS, where the endpoint is absent by definition and an ECS Task
    // Role supplies credentials through the SDK's provider chain.
    const problem = s3ConfigurationProblem()
    if (problem) {
      throw new Error(`S3 storage is not configured: ${problem}`)
    }

    this.s3Client = getS3Client()

    // Name the credential mode. "endpoint: undefined" is the correct and
    // expected state on native AWS, and an operator reading a log should be
    // able to tell that apart from a missing setting at a glance.
    const check = checkS3Configuration()
    const credentials = 'credentials' in check ? check.credentials : 'unknown'
    console.log(
      `[S3Storage] Initialized bucket=${this.bucket} region=${cfg.region} ` +
      `endpoint=${cfg.endpoint || '(native AWS)'} credentials=${credentials}`
    )
  }

  /**
   * The base URL of a genuine public CDN/host for direct object access, or null.
   *
   * Returns null when the only configured "public URL" is the S3 API endpoint
   * itself — because our shared bucket is private, so that host can't serve
   * objects without a presigned signature (it 401s). Set STORAGE_CDN_URL (or
   * point STORAGE_S3_PUBLIC_URL at a real public host / CDN in front of B2) to
   * enable direct public URLs.
   */
  private publicCdnBase(): string | null {
    // STORAGE_CDN_URL is the EXPLICIT answer: an operator naming a CDN means a
    // CDN, and it is honoured whatever the storage provider is.
    const cdn = (process.env.STORAGE_CDN_URL ?? '').trim()
    if (cdn) {
      try {
        new URL(cdn)
      } catch {
        return null
      }
      return cdn.replace(/\/$/, '')
    }

    // STORAGE_S3_PUBLIC_URL is the LEGACY provider-shaped value, and it is only
    // interpretable next to a custom endpoint: its whole job is to say "this
    // provider serves objects from a different host than its API".
    //
    // It must never be inferred without one. The old code compared the value's
    // host against the endpoint's host and returned null when they matched —
    // correct for Backblaze, but with no endpoint the comparison was against
    // the empty string, so ANY value looked like a real CDN. On native AWS with
    // Block Public Access that would have manufactured direct bucket URLs for
    // every public file, all of them 403.
    const legacy = (this.publicUrl ?? '').trim()
    if (!legacy) return null

    const endpoint = (getS3Config().endpoint ?? '').trim()
    if (!endpoint) return null

    try {
      const baseHost = new URL(legacy).host
      const epHost = new URL(endpoint).host
      if (!baseHost || baseHost === epHost) return null // the API host cannot serve objects
      return legacy.replace(/\/$/, '')
    } catch {
      return null
    }
  }

  /**
   * The bucket holding a project's files, and a client for it: this process's
   * own for a project it serves, the project's region's otherwise. A project's
   * files are never read from or written to another region's bucket
   * (./s3-config.ts s3LocationFor).
   */
  private async at(projectId: string): Promise<S3Location> {
    return s3LocationFor(await projectRegion(projectId))
  }

  /**
   * Generate S3 object key (path) for a file
   * Format: {projectId}/{bucketId}/{fileId}-{randomHash}.ext
   */
  private generateS3Key(projectId: string, bucketId: string, fileName: string): string {
    const fileId = crypto.randomUUID()
    const ext = fileName.includes('.') ? fileName.substring(fileName.lastIndexOf('.')) : ''
    const hash = crypto.randomBytes(8).toString('hex')
    return `${projectId}/${bucketId}/${fileId}-${hash}${ext}`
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
        projectId,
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

    // Note: We don't create physical S3 buckets per user bucket
    // All files go into one S3 bucket with projectId/bucketId prefixes
    console.log(`[S3Storage] Created logical bucket: ${name} (projectId: ${projectId})`)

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
      where: { projectId },
      include: {
        files: {
          // Only stored files: not deleted, and not an upload still in flight
          // (lib/storage/file-listing.ts), as the listings count them.
          where: { deletedAt: null, AND: [STORED_FILES] },
          select: { size: true },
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
      include: { files: { where: { deletedAt: null } } },
    })

    if (!bucket) {
      throw new Error('Bucket not found')
    }

    if (bucket.projectId !== projectId) {
      throw new Error('Bucket does not belong to this project')
    }

    // Delete all active files first
    for (const file of bucket.files) {
      await this.deleteFile(file.id, projectId)
    }

    // Every row of the bucket goes with it, deleted ones included, and so do
    // the names the region kept for them.
    const rows = await prisma.storageFile.findMany({ where: { bucketId }, select: { id: true } })

    // Delete bucket from database
    // history: governed by deleteBucket
    await prisma.storageBucket.delete({
      where: { id: bucketId },
    })
    await forgetFileNames(projectId, rows.map((r) => r.id))

    console.log(`[S3Storage] Deleted bucket: ${bucket.name}`)
  }

  async getBucket(bucketId: string, projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const bucket = await prisma.storageBucket.findUnique({
      where: { id: bucketId },
    })

    if (!bucket) return null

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

    if (bucket.projectId !== options.projectId) {
      throw new UploadRejectedError('BUCKET_NOT_IN_PROJECT', 'Bucket does not belong to this project')
    }

    // Type, extension and spoofing checks (lib/storage/upload-policy.ts, shared
    // with the local driver), a bucket's `type/*` families included (lib/storage/file-rules.ts)
    assertBucketAccepts(bucket, file)
    // The stored object's Content-Type.
    const detectedMimeType = file.mimeType || 'application/octet-stream'

    // Get project quotas
    const project = await prisma.project.findUnique({
      where: { id: options.projectId },
      select: {
        storageUsed: true,
        storageLimit: true,
        maxFileSize: true,
        maxFilesPerBucket: true,
      },
    })

    if (!project) {
      throw new UploadRejectedError('PROJECT_NOT_FOUND', 'Project not found')
    }

    const fileSize = BigInt(file.buffer.length)
    const checksumSha256 = checksumOf(file.buffer, options.checksumSha256)

    // ============ HARDENED QUOTA ENFORCEMENT ============
    // AUTOMATIC: No bypass, no grace period, no overrides
    const quotaCheck = await enforceStorageLifecycleQuota(
      options.projectId,
      fileSize
    )

    if (!quotaCheck.allowed) {
      throw new UploadRejectedError('STORAGE_QUOTA_EXCEEDED', quotaCheck.reason || 'Storage quota exceeded')
    }

    // ============ BILLING QUOTA ENFORCEMENT ============
    // Block if user exceeded subscription storage limit
    await enforceStorageBillingQuota(options.projectId, Number(fileSize))

    // The per-file rule both drivers share (lib/storage/upload-policy.ts).
    assertFileSize(fileSize, { bucketMaxBytes: bucket.maxFileSizeBytes })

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
          deletedAt: null,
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

    // ============ OVERWRITE STRATEGY HANDLING ============
    // A regional project's rows hold a stand-in for each name, so a name is
    // looked up by its stand-in (lib/storage/file-names.ts).
    const settled = options.replaces !== undefined
    const existingFile = options.replaces === null ? null : await prisma.storageFile.findFirst({
      where: {
        bucketId,
        name: await storedFileName(options.projectId, file.name),
        deletedAt: null,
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
          // Soft delete the existing file (handled in transaction below)
          break

        case 'version':
          version = existingFile.version + 1
          finalFileName = nameWithSuffix(file.name, `_v${version}`)
          break

        case 'auto_rename':
        default:
          // The same name, numbered, its folders and extension kept as they
          // were (lib/storage/object-name.ts), on both drivers.
          let counter = 1
          
          while (true) {
            const candidateName = nameWithSuffix(file.name, `_${counter}`)
            const exists = await prisma.storageFile.findFirst({
              where: {
                bucketId,
                name: await storedFileName(options.projectId, candidateName),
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

    // ============ CRYPTOGRAPHICALLY UNIQUE STORAGE PATH ============
    // GUARANTEE: No collisions, namespace isolation, traceable
    const { path: s3Key, fileId } = generateUniqueStoragePath(
      options.projectId,
      bucketId,
      finalFileName
    )

    // The bucket's policy is the ceiling at WRITE time, exactly as in the local
    // driver: a caller-supplied `true` must not plant a world-readable row in a
    // private bucket and leave the serving path to quietly clean up after it.
    // This driver is the one Cloud runs, and it was the only writer without the
    // clamp.
    const bucketPolicy = bucket.accessPolicy ?? (bucket.isPublic ? 'public_read' : 'private')
    const fileIsPublic = clampIsPublic(options?.isPublic, bucketPolicy)
    // A public object says how long it may be kept, as the app's own download
    // route does when it serves the bytes itself. Behind a CDN the object's
    // headers are the response, and without one every view of a public image
    // went back to the edge. The key is new on every upload, so the bytes at
    // it never change. A private object carries none: who may read it is
    // decided per request.
    const cacheControl = cacheControlFor(bucketPolicy, fileIsPublic)

    // Upload to S3, in the bucket of the project's own region.
    const encodedName = metadataName(file.name)
    try {
      const at = await this.at(options.projectId)
      await at.client.send(
        new PutObjectCommand({
          Bucket: at.bucket,
          Key: s3Key,
          Body: file.buffer,
          ContentType: detectedMimeType,
          ...(cacheControl.startsWith('public') ? { CacheControl: cacheControl } : {}),
          // Only when the client declared one: S3 then checks the bytes against
          // it as well. Not sent otherwise, since an S3-compatible store a
          // self-hoster runs may not take it.
          ...(options.checksumSha256 ? { ChecksumSHA256: checksumSha256 } : {}),
          // Sent as headers, so ASCII only: the name percent-encoded
          // (lib/storage/name-headers.ts). Sent as it was, a name with an
          // accent or in another script failed every upload.
          Metadata: {
            projectId: options.projectId,
            bucketId: bucketId,
            ...(encodedName ? { originalName: encodedName } : {}),
            uploadedBy: options.uploadedBy || 'unknown',
          },
        })
      )
    } catch (error) {
      console.error('[S3Storage] Upload failed:', error)
      throw new Error(`Failed to upload file to S3: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }

    // The names, kept in the project's region before its row exists when the
    // project is kept there; the row then holds their stand-ins.
    const fileRowId = crypto.randomUUID()
    const stored = await keepFileNames(options.projectId, fileRowId, { name: finalFileName, originalName })

    // Create database record and update project storage usage
    let storageFile: Awaited<ReturnType<typeof prisma.storageFile.create>>
    try {
    storageFile = await prisma.$transaction(async (tx) => {
      // The name is claimed under its lock: of two uploads racing for it, one
      // writes its row and the other is refused.
      if (noOverwrite || settled) {
        await lockObjectName(tx, bucketId, stored.name)
        if (await nameHeld(tx, bucketId, stored.name, options.claimedBy, existingFile?.id)) throw fileExistsError(finalFileName)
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

        await tx.project.update({
          where: { id: options.projectId },
          data: {
            storageUsed: {
              decrement: existingFile.size,
            },
          },
        })
      }

      const newFile = await tx.storageFile.create({
        data: {
          id: fileRowId,
          bucketId,
          name: stored.name,
          originalName: stored.originalName,
          version,
          path: s3Key, // S3 key is stored as path
          size: BigInt(file.buffer.length),
          mimeType: detectedMimeType || null,
          // Clamped to the bucket's policy above, before the object was written.
          isPublic: fileIsPublic,
          projectId: options.projectId,
          uploadedBy: options?.uploadedBy || null,
          metadata: {
            ...(options?.uploader ? { uploader: { ...options.uploader } } : {}),
            checksumSha256,
            ...(options.exact ? { exact: true } : {}),
          },
        },
      })

      await tx.project.update({
        where: { id: options.projectId },
        data: {
          storageUsed: {
            increment: BigInt(file.buffer.length),
          },
        },
      })

      return newFile
    })
    } catch (error) {
      // Refused, or failed, after the object was written: it is no file's.
      try {
        const at = await this.at(options.projectId)
        await at.client.send(new DeleteObjectCommand({ Bucket: at.bucket, Key: s3Key }))
      } catch (cleanupError) {
        console.error(`[S3Storage] Could not remove the object of a refused upload: ${s3Key}`, cleanupError)
      }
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
      checksumSha256,
      version: storageFile.version,
      uploadedBy: storageFile.uploadedBy,
      createdAt: storageFile.createdAt,
    })

    // Generate URL
    const url = await this.getFileUrl(storageFile.id, options.projectId, 3600)

    console.log(`[S3Storage] Uploaded: ${storageFile.name} (${fileSize} bytes) to ${s3Key}`)

    return {
      id: storageFile.id,
      name: finalFileName,
      path: storageFile.path,
      url,
      size: storageFile.size, // Keep as BigInt
    }
  }

  async listFiles(bucketId: string | undefined, projectId: string, options?: { limit?: number; offset?: number } & FileListFilter) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const where = await this.filesWhere(bucketId, projectId, options ?? {})

    const rows = await prisma.storageFile.findMany({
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
    const files = await withFileNames(projectId, rows)

    return Promise.all(
      files.map(async (file) => ({
        id: file.id,
        name: file.name,
        size: file.size, // Keep as BigInt
        mimeType: file.mimeType,
        isPublic: file.isPublic,
        uploadedBy: file.uploadedBy ?? null,
        uploader: uploaderOf(file),
        bucket: file.bucket.name,
        createdAt: file.createdAt,
        url: await this.getFileUrl(file.id, projectId, 3600),
      }))
    )
  }

  /**
   * How many active files match — the same WHERE as listFiles. Counts the
   * metadata DB, not S3, so it is cheap and identical across blob drivers.
   */
  async countFiles(bucketId: string | undefined, projectId: string, filter?: string | FileListFilter): Promise<number> {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }
    const where = await this.filesWhere(bucketId, projectId, typeof filter === 'string' ? { search: filter } : filter ?? {})
    return prisma.storageFile.count({ where })
  }

  /**
   * The rows a listing reads and counts: the project's (and bucket's) stored
   * files, narrowed as asked (lib/storage/file-listing.ts). Active files only,
   * never an upload still in flight. A regional project's names are kept in
   * its region, so they are searched there (lib/storage/file-names.ts).
   */
  private async filesWhere(bucketId: string | undefined, projectId: string, filter: FileListFilter): Promise<Prisma.StorageFileWhereInput> {
    const and: Prisma.StorageFileWhereInput[] = [STORED_FILES]
    if (filter.search) {
      const ids = await fileIdsNamed(projectId, filter.search, 'contains')
      and.push(ids ? { id: { in: ids } } : { name: { contains: likePattern(filter.search), mode: 'insensitive' } })
    }
    if (filter.prefix) {
      const ids = await fileIdsNamed(projectId, filter.prefix, 'starts')
      and.push(ids ? { id: { in: ids } } : { name: { startsWith: likePattern(filter.prefix) } })
    }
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

    if (!file || file.deletedAt) return null

    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    try {
      const at = await this.at(projectId)
      const response = await at.client.send(
        new GetObjectCommand({
          Bucket: at.bucket,
          Key: file.path,
        })
      )

      const buffer = await this.streamToBuffer(response.Body as any)

      return {
        path: file.path,
        buffer,
        mimeType: file.mimeType,
        name: (await withFileName(projectId, file)).name,
      }
    } catch (error) {
      // NOT `return null`. See the local driver and lib/storage/errors.ts: the
      // metadata row exists, so an unreachable endpoint, a wrong credential or
      // a missing key is a storage fault, not evidence the object was deleted.
      console.error(`[S3Storage] Failed to get file ${file.path}:`, error)
      throw new StorageUnavailableError(
        `the bytes for file ${fileId} could not be read from object storage`,
        error,
      )
    }
  }

  async getFileUrl(fileId: string, projectId: string, expiresIn?: number): Promise<string> {
    return (await this.getFileLink(fileId, projectId, expiresIn)).url
  }

  /**
   * A link to the file and when it stops working, decided by the code that
   * makes it: null for a link that does not expire (a public file's address),
   * otherwise the moment its signature ends. Answers that worked the time out
   * on their own disagreed with the links (production audit, 2026-12-05, S13).
   */
  async getFileLink(fileId: string, projectId: string, expiresIn?: number): Promise<{ url: string; expiresAt: Date | null }> {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
      include: { bucket: { select: { accessPolicy: true } } },
    })

    if (!file || file.deletedAt) {
      throw new Error('File not found')
    }

    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // The CDN fronts this process's own bucket only. A file kept in another
    // region's bucket is handed out as a presigned URL from that bucket.
    const at = await this.at(projectId)

    // ── Public files ─────────────────────────────────────────────────────────
    // A public file needs a permanent, auth-free URL. We must NOT hand out a raw
    // S3-endpoint URL: the shared bucket is PRIVATE (per-object presigned
    // access), so a direct `{endpoint}/{bucket}/{key}` URL returns 401. Only a
    // genuine CDN/public host (different from the S3 API endpoint) can serve the
    // object directly.
    //
    // "Public" is the download route's rule (mayRead): the bucket's CURRENT
    // policy must permit public objects AND the file must be marked public. The
    // file's flag alone outlives a bucket tightened to private, and a permanent
    // public URL for such a file is one the route refuses (or, via a public
    // CDN host, one that serves what the owner made private).
    if (policyAllowsPublic(file.bucket.accessPolicy) && file.isPublic) {
      // A SIGNED CDN serves nothing unsigned, so a public file's permanent URL
      // is the app route, which mints a fresh signed URL on every request.
      const cdnBase = !at.local || signedCdnConfig() ? null : this.publicCdnBase()
      if (cdnBase) {
        return { url: `${cdnBase}/${file.path}`, expiresAt: null }
      }
      // No real CDN → serve through the app's stable public download route
      // (auth-free for public files, never expires — same shape the local
      // driver uses, so public URLs are identical across drivers).
      const appUrl = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
      if (appUrl) {
        return { url: `${appUrl}/api/storage/files/${fileId}/download`, expiresAt: null }
      }
      // Last resort (no app URL configured): fall through to a presigned URL.
    }

    // Past the egress grace period a presigned URL would let the bytes leave
    // straight from the bucket, around the restriction. Hand out the app's own
    // download URL instead: it answers the restriction, with its reason, to
    // everyone except the project's members (lib/usage/restrictions.ts).
    const appUrlForRestriction = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
    if (appUrlForRestriction && (await projectRestriction(projectId, 'egress_bytes')).restricted) {
      return { url: `${appUrlForRestriction}/api/storage/files/${fileId}/download`, expiresAt: null }
    }

    // Served from the edge when a signed CDN fronts the bucket (lib/storage/cdn.ts):
    // the same short-lived grant, without the bucket's egress price.
    const cdn = at.local ? signedCdnConfig() : null
    if (cdn) {
      return signCdnLink(file.path, generatePresignedUrlExpiry(expiresIn), cdn)
    }

    // ============ PRESIGNED URLs ONLY (HARDENED) ============
    // ENFORCED: Time-limited URLs, no direct access
    // Maximum 24-hour expiry enforced
    const safeExpiry = generatePresignedUrlExpiry(expiresIn)

    const command = new GetObjectCommand({
      Bucket: at.bucket,
      Key: file.path,
    })

    const signedAt = Date.now()
    const url = await getSignedUrl(at.client, command, {
      expiresIn: safeExpiry,
    })

    // A presigned URL stops working when the credentials that signed it
    // expire, whatever expiry it names. A task role's credentials are
    // temporary (ECS rotates them every 1 to 6 hours), so a link can end
    // before its X-Amz-Expires (https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html).
    const named = signedAt + safeExpiry * 1000
    const credentialsEnd = await credentialsExpiry(at.client)
    return { url, expiresAt: new Date(credentialsEnd ? Math.min(named, credentialsEnd.getTime()) : named) }
  }

  /**
   * Always presigned, even for a public file. A presigned GetObject goes to the
   * bucket and never touches the app, so it is unaffected by the download
   * route's pause refusal, which is the whole point of an export link.
   */
  async getExportUrl(fileId: string, projectId: string, ttlSeconds: number): Promise<string> {
    const file = await prisma.storageFile.findUnique({
      where: { id: fileId },
      select: { projectId: true, deletedAt: true, path: true },
    })
    if (!file || file.deletedAt) throw new Error('File not found')
    if (file.projectId !== projectId) throw new Error('File does not belong to this project')

    const at = await this.at(projectId)
    return getSignedUrl(at.client, new GetObjectCommand({ Bucket: at.bucket, Key: file.path }), {
      expiresIn: generatePresignedUrlExpiry(ttlSeconds),
    })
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

    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // Soft delete
    await prisma.$transaction(async (tx) => {
      await tx.storageFile.update({
        where: { id: fileId },
        data: {
          deletedAt: new Date(),
          deletedBy: deletedBy || null,
        },
      })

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
    console.log(`[S3Storage] Soft deleted: ${file.name} (S3 key: ${file.path})`)
    // Note: Physical S3 deletion happens via cleanup job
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
      where: { 
        bucketId,
        deletedAt: null,
        // Stored files only, as the listings count them (lib/storage/file-listing.ts).
        AND: [STORED_FILES],
      },
      select: { size: true },
    })

    return {
      fileCount: files.length,
      totalSize: files.reduce((sum, file) => sum + file.size, BigInt(0)),
    }
  }

  async getProjectStats(projectId: string) {
    if (!projectId) {
      throw new Error('Project ID is required for tenant isolation')
    }

    // Stored files only, as the listings count them (lib/storage/file-listing.ts).
    const where = { projectId, deletedAt: null, AND: [STORED_FILES] }

    const [files, buckets] = await Promise.all([
      prisma.storageFile.findMany({
        where,
        select: {
          size: true,
          bucketId: true,
          bucket: {
            select: { name: true },
          },
        },
      }),
      prisma.storageBucket.findMany({
        where: { projectId },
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

  /**
   * Permanently delete a file from S3 and database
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

    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // Delete from S3. Outside the try: a region whose storage this process
    // cannot reach keeps the row, rather than leaving its object behind.
    const at = await this.at(projectId)
    try {
      await at.client.send(
        new DeleteObjectCommand({
          Bucket: at.bucket,
          Key: file.path,
        })
      )
      console.log(`[S3Storage] Permanently deleted from S3: ${file.path}`)
    } catch (error) {
      console.error(`[S3Storage] Failed to delete from S3: ${file.path}`, error)
    }

    // Delete database record, and the names the region kept for it
    await prisma.storageFile.delete({
      where: { id: fileId },
    })
    await forgetFileNames(projectId, [fileId])
    await removeStorageObject(projectId, fileId)
  }

  /**
   * Background cleanup job: Permanently delete soft-deleted files older than X days
   */
  async cleanupDeletedFiles(daysOld: number = 30) {
    const cutoffDate = new Date()
    cutoffDate.setDate(cutoffDate.getDate() - daysOld)

    console.log(`[S3Storage Cleanup] Looking for soft-deleted files older than ${daysOld} days...`)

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
      },
    })

    console.log(`[S3Storage Cleanup] Found ${filesToDelete.length} files to permanently delete`)

    let successCount = 0
    let errorCount = 0

    for (const file of filesToDelete) {
      try {
        // Each file in its own project's region's bucket.
        const at = await this.at(file.projectId)
        await at.client.send(
          new DeleteObjectCommand({
            Bucket: at.bucket,
            Key: file.path,
          })
        )

        await prisma.storageFile.delete({
          where: { id: file.id },
        })
        await forgetFileNames(file.projectId, [file.id])
        await removeStorageObject(file.projectId, file.id)

        successCount++
        console.log(`[S3Storage Cleanup] Permanently deleted: ${file.name}`)
      } catch (error) {
        errorCount++
        console.error(`[S3Storage Cleanup] Failed to delete file ${file.id}:`, error)
      }
    }

    console.log(`[S3Storage Cleanup] Complete. Success: ${successCount}, Errors: ${errorCount}`)

    return {
      totalProcessed: filesToDelete.length,
      successCount,
      errorCount,
    }
  }

  /**
   * Restore a soft-deleted file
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

    if (file.projectId !== projectId) {
      throw new Error('File does not belong to this project')
    }

    // A file that was never to be written over does not come back over one
    // that took its name meanwhile (lib/storage/object-claims.ts).
    const bucketOf = await prisma.storageBucket.findUnique({ where: { id: file.bucketId }, select: { overwriteStrategy: true, uploadPolicy: true } })
    const guarded = mustNotOverwrite(bucketOf ?? { uploadPolicy: null }, (file.metadata as { exact?: unknown } | null)?.exact === true)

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

  // Helper: Convert stream to buffer
  private async streamToBuffer(stream: any): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
}
