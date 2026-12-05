/**
 * THE BUCKETS BACKENLY MAKES FOR A VIDEO OR ASSET TABLE
 * ====================================================
 *
 * Creating a table whose name says it holds generated media or uploads
 * (`render_jobs`, `videos`, `uploads`…) also makes three buckets, so the
 * developer does not have to ask (lib/ai/minimal-executor.ts, CREATE_TABLE).
 * They were created with only a name and a public flag, so each took the
 * column defaults: `thumbnails`, meant to serve public previews, was private
 * (accessPolicy `private`, isPublic true); all three took uploads from any
 * signed-in user; and `videos` took files of 10 MB and none of them videos
 * (production audit, 2026-12-05, S12).
 *
 * Each now says what it is for. Like any bucket Backenly makes, only the
 * app's server uploads into them until someone chooses otherwise
 * (lib/storage/upload-access.ts, NEW_BUCKET_UPLOADS). The video buckets take
 * the types and size the multipart upload gives a bucket it creates
 * (app/api/v1/[projectId]/storage/upload-multipart/route.ts). A bucket of the
 * same name that already exists is left exactly as it is.
 */
import { NEW_BUCKET_UPLOADS, type UploadRule } from '@/lib/storage/upload-access'

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp']
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
const DOCUMENT_EXTENSIONS = ['.pdf', '.txt', '.csv']
const DOCUMENT_MIME_TYPES = ['application/pdf', 'text/plain', 'text/csv']
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.ogv', '.mov', '.avi']
const VIDEO_MIME_TYPES = ['video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-msvideo']

/** The largest file a video bucket takes: the multipart upload's own ceiling. */
const VIDEO_MAX_BYTES = BigInt(parseInt(process.env.STORAGE_SIGNED_MAX_BYTES || String(2 * 1024 * 1024 * 1024), 10))
/** A bucket's default largest file (prisma/schema.prisma, StorageBucket.maxFileSizeBytes). */
const DEFAULT_MAX_BYTES = BigInt(10 * 1024 * 1024)

export interface MediaBucket {
  name: string
  accessPolicy: 'public_read' | 'private'
  isPublic: boolean
  uploadPolicy: UploadRule
  allowedExtensions: string[]
  allowedMimeTypes: string[]
  maxFileSizeBytes: bigint
}

export const MEDIA_BUCKETS: readonly MediaBucket[] = [
  {
    // The generated videos: private, served through signed links.
    name: 'videos',
    accessPolicy: 'private',
    isPublic: false,
    uploadPolicy: NEW_BUCKET_UPLOADS,
    allowedExtensions: [...IMAGE_EXTENSIONS, ...DOCUMENT_EXTENSIONS, ...VIDEO_EXTENSIONS],
    allowedMimeTypes: [...IMAGE_MIME_TYPES, ...DOCUMENT_MIME_TYPES, ...VIDEO_MIME_TYPES],
    maxFileSizeBytes: VIDEO_MAX_BYTES,
  },
  {
    // Preview images anyone may see.
    name: 'thumbnails',
    accessPolicy: 'public_read',
    isPublic: true,
    uploadPolicy: NEW_BUCKET_UPLOADS,
    allowedExtensions: IMAGE_EXTENSIONS,
    allowedMimeTypes: IMAGE_MIME_TYPES,
    maxFileSizeBytes: DEFAULT_MAX_BYTES,
  },
  {
    // The material a job starts from: private.
    name: 'source-assets',
    accessPolicy: 'private',
    isPublic: false,
    uploadPolicy: NEW_BUCKET_UPLOADS,
    allowedExtensions: [...IMAGE_EXTENSIONS, ...DOCUMENT_EXTENSIONS, ...VIDEO_EXTENSIONS],
    allowedMimeTypes: [...IMAGE_MIME_TYPES, ...DOCUMENT_MIME_TYPES, ...VIDEO_MIME_TYPES],
    maxFileSizeBytes: VIDEO_MAX_BYTES,
  },
]
