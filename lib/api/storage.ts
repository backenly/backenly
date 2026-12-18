import { apiRequest } from './client'

export interface StorageBucket {
  id: string
  name: string
  isPublic: boolean
  /** 'public_read' | 'cdn_cacheable' | 'private' | 'owner_only' | 'policies'. */
  accessPolicy?: string
  /** Who may upload into it: 'signed_in' | 'listed:<table>.<column>' | 'server_only' | 'policies' (lib/storage/upload-access.ts). */
  uploads?: string
  /** Which files it takes (lib/storage/file-rules.ts): MIME types (empty for any), extensions from before, the largest file. */
  rules?: { allowedTypes: string[]; allowedExtensions: string[]; maxFileSizeBytes: number; maxFileSizeMb: number }
  fileCount?: number
  totalSize?: number // BigInt converted to number for JSON
}

export interface StorageFile {
  id: string
  name: string
  size: number // BigInt converted to number for JSON
  mimeType: string | null
  isPublic: boolean
  bucket: string
  createdAt: string | Date
  url: string
  /**
   * Who sent it: a signed-in end user (by email), Anonymous (the public key
   * with no signed-in user), a server key, or a console account. Null when the
   * upload predates this being recorded.
   */
  uploader?: { kind: 'end_user' | 'anonymous' | 'server_key' | 'console'; label: string } | null
}

export interface StorageStats {
  totalFiles: number
  totalSize: number // BigInt converted to number for JSON
  buckets: Array<{
    name: string
    fileCount: number
    totalSize: number // BigInt converted to number for JSON
  }>
}

export interface BucketsResponse {
  buckets: StorageBucket[]
}

export interface FilesResponse {
  files: StorageFile[]
  /** Files matching the query on the SERVER — may exceed files.length. */
  total?: number
}

export interface StatsResponse {
  stats: StorageStats
}

export interface CreateBucketRequest {
  name: string
  projectId?: string
  isPublic?: boolean
}

export interface UploadFileRequest {
  file: File
  bucketId: string
  isPublic?: boolean
  projectId?: string
}

// List buckets
export async function getBuckets(projectId?: string): Promise<StorageBucket[]> {
  const data: BucketsResponse = await apiRequest<BucketsResponse>(`/api/storage/buckets`)
  return data.buckets
}
/**
 * The buckets plus what holds for all of them, for surfaces that need both.
 *
 * `getBuckets` stays as it is so existing callers are untouched; this is the
 * shape the storage panel needs, because the CDN caveat is a property of the
 * deployment, and whether the project's own SQL policies can decide a bucket is
 * one of the project, rather than of any one bucket.
 */
export async function getBucketsWithCaveat(
  projectId?: string,
): Promise<{ buckets: StorageBucket[]; cdnServesPublicObjects: boolean; ownPolicies: boolean }> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''
  const res = await apiRequest<{ buckets: StorageBucket[]; cdnServesPublicObjects?: boolean; ownPolicies?: boolean }>(
    `/api/storage/buckets${qs}`,
  )
  return {
    buckets: res.buckets ?? [],
    cdnServesPublicObjects: Boolean(res.cdnServesPublicObjects),
    ownPolicies: Boolean(res.ownPolicies),
  }
}


// Create bucket
export async function createBucket(
  request: CreateBucketRequest
): Promise<StorageBucket> {
  const data = await apiRequest<{ bucket: StorageBucket }>('/api/storage/buckets', {
    method: 'POST',
    body: JSON.stringify(request),
  })
  return data.bucket
}

// Delete bucket
/**
 * Change which policy governs reads from a bucket.
 *
 * Takes effect on the NEXT request for any object in it, because the serving
 * path evaluates the bucket's current policy rather than a flag copied onto each
 * file at upload. That is the whole point: before, this call returned success
 * and every existing object stayed readable.
 */
export async function updateBucketPolicy(
  bucketId: string,
  accessPolicy: string,
): Promise<StorageBucket> {
  const res = await apiRequest<{ bucket: StorageBucket }>(
    `/api/storage/buckets/${bucketId}`,
    { method: 'PATCH', body: JSON.stringify({ accessPolicy }) },
  )
  return res.bucket
}

/**
 * Change who may upload into a bucket: 'signed_in' (any signed-in user of the
 * app), 'listed:<table>.<column>' (only the users with a row in that table) or
 * 'server_only' (only the app's server, with a service-role key). It applies
 * from the next upload.
 */
export async function updateBucketUploads(bucketId: string, uploads: string): Promise<StorageBucket> {
  const res = await apiRequest<{ bucket: StorageBucket }>(`/api/storage/buckets/${bucketId}`, {
    method: 'PATCH',
    body: JSON.stringify({ uploads }),
  })
  return res.bucket
}

/**
 * Change which files a bucket takes: `allowedTypes` (MIME types, `image/*`
 * for a family, [] for any) and `maxFileSizeMb`. Only what is sent changes;
 * sending the types also empties the bucket's extension list. It applies from
 * the next upload.
 */
export async function updateBucketFileRules(
  bucketId: string,
  change: { allowedTypes?: string[]; maxFileSizeMb?: number },
): Promise<StorageBucket> {
  const res = await apiRequest<{ bucket: StorageBucket }>(`/api/storage/buckets/${bucketId}`, {
    method: 'PATCH',
    body: JSON.stringify(change),
  })
  return res.bucket
}

export async function deleteBucket(bucketId: string): Promise<void> {
  await apiRequest(`/api/storage/buckets/${bucketId}`, {
    method: 'DELETE',
  })
}

// List files
export async function getFiles(options?: {
  bucketId?: string
  projectId?: string
  limit?: number
  offset?: number
  search?: string
}): Promise<{ files: StorageFile[]; total: number }> {
  const params = new URLSearchParams()
  if (options?.bucketId) params.append('bucketId', options.bucketId)
  if (options?.limit) params.append('limit', options.limit.toString())
  if (options?.offset) params.append('offset', options.offset.toString())
  if (options?.search) params.append('search', options.search)

  const url = `/api/storage/files${params.toString() ? `?${params.toString()}` : ''}`
  const data: FilesResponse = await apiRequest<FilesResponse>(url)
  return { files: data.files, total: data.total ?? data.files.length }
}

// Upload file
export async function uploadFile(
  request: UploadFileRequest,
  onProgress?: (progress: number) => void
): Promise<StorageFile> {
  const formData = new FormData()
  formData.append('file', request.file)
  formData.append('bucketId', request.bucketId)
  if (request.isPublic !== undefined) {
    formData.append('isPublic', request.isPublic.toString())
  }
  if (request.projectId) {
    formData.append('projectId', request.projectId)
  }

  // Use XMLHttpRequest for progress tracking
  return new Promise(async (resolve, reject) => {
    try {
      // Get projectId and auth token for tenant isolation
      const { getCurrentProjectId } = await import('./client')
      const projectId = await getCurrentProjectId()
      const authToken = localStorage.getItem('auth-token')
      
      const xhr = new XMLHttpRequest()

      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable && onProgress) {
          const progress = (e.loaded / e.total) * 100
          onProgress(progress)
        }
      })

      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText)
            resolve(data.file)
          } catch (error) {
            reject(new Error('Failed to parse response'))
          }
        } else {
          // The upload route answers a refusal as { message, code } (a blocked
          // type, a file over the bucket's limit, a full quota); only a
          // tenant refusal answers { error }. Reading `error` alone turned
          // every refusal into "Failed to upload file".
          let reason: string | null = null
          try {
            const body = JSON.parse(xhr.responseText)
            reason =
              typeof body?.message === 'string' && body.message ? body.message
              : typeof body?.error === 'string' && body.error ? body.error
              : null
          } catch {
            /* not JSON */
          }
          reject(new Error(reason ?? 'Failed to upload file'))
        }
      })

      xhr.addEventListener('error', () => {
        reject(new Error('Network error'))
      })

      // Upload is its own route — /api/storage/files only has a GET (list).
      // Posting there returned 405 and silently broke every dashboard upload.
      xhr.open('POST', '/api/storage/upload')
      
      // Add headers for tenant isolation
      if (projectId) {
        xhr.setRequestHeader('X-Project-Id', projectId)
      }
      if (authToken) {
        xhr.setRequestHeader('Authorization', `Bearer ${authToken}`)
      }
      
      xhr.send(formData)
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Failed to setup upload'))
    }
  })
}

// Delete file
export async function deleteFile(fileId: string): Promise<void> {
  await apiRequest(`/api/storage/files/${fileId}`, {
    method: 'DELETE',
  })
}

// Delete multiple files
export async function deleteFiles(fileIds: string[]): Promise<void> {
  await apiRequest('/api/storage/files/bulk', {
    method: 'DELETE',
    body: JSON.stringify({ fileIds }),
  })
}

/**
 * Storage against the plan's limit, as uploads are checked: the plan's
 * storage is pooled across every project of the account, so `used` is all of
 * them and `projectUsed` this one.
 */
export interface StorageQuota {
  used: number
  limit: number
  projectUsed: number
}

export async function getStorageQuota(): Promise<StorageQuota> {
  const res = await apiRequest<{ used?: string; limit?: string; projectUsed?: string }>('/api/storage/quota')
  const used = Number(res?.used)
  const limit = Number(res?.limit)
  const projectUsed = Number(res?.projectUsed ?? 0)
  if (!Number.isFinite(used) || !Number.isFinite(limit) || !Number.isFinite(projectUsed)) {
    throw new Error('The storage quota could not be read.')
  }
  return { used, limit, projectUsed }
}

// Get storage stats
export async function getStorageStats(projectId?: string): Promise<StorageStats> {
  const data: StatsResponse = await apiRequest<StatsResponse>('/api/storage/stats')
  return data.stats
}

