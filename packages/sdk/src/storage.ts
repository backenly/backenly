import type { BackenlyClient } from './client.js'
import type { StorageUploadResponse } from './types.js'
import { BackenlyError, errorFromResponse, normalizeError, pathSegment } from './errors.js'

export interface StorageUploadOptions {
  /**
   * Bucket name to upload into. Defaults to 'default', which the first upload
   * into it creates: private, taking uploads from any signed-in user of the
   * app, and files up to 10 MB of jpg, png, gif, webp, pdf, txt and csv.
   */
  bucket?: string
  /** Make the file publicly accessible. Defaults to false. */
  isPublic?: boolean
  /** Optional image resize: width in pixels (images only). */
  width?: number
  /** Optional image resize: height in pixels (images only). */
  height?: number
  /** Output format for images: 'webp' | 'jpeg' | 'png'. */
  format?: 'webp' | 'jpeg' | 'png'
  /** JPEG/WebP quality 1–100. Defaults to 85. */
  quality?: number
  /**
   * Store the file under exactly `path` (folders with "/"), or not at all:
   * refused with a 409 BackenlyError (`code` CONFLICT, `details.reason`
   * FILE_EXISTS) if another file holds that name or is being uploaded to it,
   * never renamed or replaced.
   */
  exact?: boolean
  /** Base64 SHA-256 of the bytes. The server refuses the upload (400 CHECKSUM_MISMATCH) when they differ. */
  checksumSha256?: string
}

/** A signed link to one file. */
export interface SignedUrl {
  fileId: string
  path: string
  signedUrl: string
  /** When the link stops working; null for a public file, whose address does not expire. */
  expiresAt: string | null
}

export interface SignedUploadOptions {
  bucket?: string
  /** A folder inside the bucket; the file's name is path + "/" + filename. */
  path?: string
  filename: string
  contentType: string
  contentLength: number
  isPublic?: boolean
  /** Claim the exact name now: a second signer for it gets a 409 at once. */
  exact?: boolean
  /** Base64 SHA-256 of the bytes; the upload must carry exactly these bytes. */
  checksumSha256?: string
}

/** What createSignedUploadUrl() returns, for uploadToSignedUrl(). */
export interface SignedUpload {
  uploadUrl: string
  fileId: string
  expiresAt: string
  method: 'PUT' | 'POST'
  maxBytes: number
  name: string
  /** Headers the PUT must send. */
  headers?: Record<string, string>
  /** Form fields a POST upload sends (a deployment storing files on its own disk). */
  fields?: Record<string, string>
}

export class StorageModule {
  constructor(private client: BackenlyClient) {}

  /**
   * Upload a file to storage.
   *
   * @example
   * // Basic upload
   * const result = await backend.storage.upload(file, 'avatars/user123.jpg')
   *
   * // Upload to specific bucket, auto-convert to WebP
   * const result = await backend.storage.upload(file, 'photos/hero.jpg', {
   *   bucket: 'images',
   *   format: 'webp',
   *   width: 1200,
   *   quality: 85,
   * })
   */
  async upload(
    file: File,
    path?: string,
    options?: StorageUploadOptions
  ): Promise<StorageUploadResponse> {
    try {
      const projectId = this.client.getProjectId()
      const formData = new FormData()
      formData.append('file', file)
      formData.append('bucket', options?.bucket || 'default')
      formData.append('path', path || file.name)
      if (options?.isPublic !== undefined) {
        formData.append('isPublic', String(options.isPublic))
      }
      if (options?.exact) {
        formData.append('exact', 'true')
      }

      // Upload rides raw fetch (FormData), not client.request(), so resolve
      // the auto-fetched anon key ourselves before building headers.
      const apiKey = await this.client.ensureApiKey()
      const userToken = this.client.getUserToken()
      const headers: HeadersInit = {}
      // Project key goes in x-api-key; Authorization is the end-user JWT's slot.
      if (apiKey) {
        headers['x-api-key'] = apiKey
      }
      if (userToken) {
        headers['X-User-Token'] = userToken
      }
      if (options?.checksumSha256) {
        headers['x-amz-checksum-sha256'] = options.checksumSha256
      }

      // Build query string for optional image processing
      const qs = new URLSearchParams()
      if (options?.width)   qs.set('width', String(options.width))
      if (options?.height)  qs.set('height', String(options.height))
      if (options?.format)  qs.set('format', options.format)
      if (options?.quality) qs.set('quality', String(options.quality))
      const query = qs.toString() ? `?${qs.toString()}` : ''

      const response = await fetch(
        `${this.client.getApiUrl()}/api/v1/${projectId}/storage/upload${query}`,
        { method: 'POST', headers, body: formData }
      )

      if (!response.ok) {
        // The API's own message, code, status and details, built as
        // client.request() builds them (errors.ts).
        throw await errorFromResponse(response, 'Upload')
      }

      const json = await response.json()
      // v1 API wraps response in { data: { ... } }
      const data = json.data ?? json
      return {
        url: this.absolute(data.url),
        path: data.path,
        size: data.size,
        id: data.id,
        name: data.name,
        contentType: data.contentType,
      } as StorageUploadResponse
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Delete a file by its ID (returned from upload).
   */
  async delete(fileId: string): Promise<{ success: boolean }> {
    try {
      const projectId = this.client.getProjectId()
      const response = await this.client.request(
        `/api/v1/${projectId}/storage/files/${pathSegment(fileId, 'A file id')}`,
        { method: 'DELETE' }
      )
      const data = response?.data ?? response
      return { success: data?.deleted ?? true }
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * The address a file is served at, by its ID (returned from upload).
   *
   * A public file, in a bucket whose policy lets files be public, is served
   * there to anyone, so the address works as an `<img src>`. Any other file is
   * served only to a reader its bucket's policy allows: for one of those, use
   * the signed `url` that `upload()` returned.
   *
   * @example
   * const { id } = await backend.storage.upload(file, 'me.png', { bucket: 'avatars', isPublic: true })
   * avatar.src = backend.storage.getUrl(id)
   */
  getUrl(fileId: string): string {
    return `${this.client.getApiUrl()}/api/storage/files/${encodeURIComponent(fileId)}/download`
  }

  /**
   * A link to one file that works for `expiresIn` seconds (10 to 604800; an
   * hour when absent). Longer than an hour only for a service-role key or the
   * file's uploader. On Backenly Cloud a link lasts at most 24 hours, and an
   * S3-signed one ends when the server credentials that signed it do, if
   * sooner: `expiresAt` says when the link really ends.
   *
   * @example
   * const { signedUrl } = await backend.storage.createSignedUrl(fileId, 60)
   */
  async createSignedUrl(fileId: string, expiresIn?: number): Promise<SignedUrl> {
    try {
      const projectId = this.client.getProjectId()
      const query = expiresIn !== undefined ? `?expiresIn=${encodeURIComponent(String(expiresIn))}` : ''
      const response = await this.client.request(
        `/api/v1/${projectId}/storage/files/${pathSegment(fileId, 'A file id')}${query}`,
        { method: 'GET' },
      )
      const data = response?.data ?? response
      return {
        fileId: data.id,
        path: data.name ?? data.path,
        signedUrl: this.absolute(data.url),
        expiresAt: data.expiresAt ?? null,
      }
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Links to up to 100 files at once, by id or by name in one bucket, each
   * lasting `expiresIn` seconds. It signs any file of the project, so it takes
   * a service-role key, from your server, after it has checked who may see
   * the files. Each entry is a link, or `{ error }` for a file not found.
   *
   * @example
   * const links = await admin.storage.createSignedUrls({ bucket: 'submissions', paths }, 60)
   */
  async createSignedUrls(
    files: { fileIds: string[] } | { bucket: string; paths: string[] },
    expiresIn?: number,
  ): Promise<Array<SignedUrl | { fileId?: string; path?: string; error: string }>> {
    try {
      const projectId = this.client.getProjectId()
      const response = await this.client.request(`/api/v1/${projectId}/storage/sign`, {
        method: 'POST',
        body: JSON.stringify({ ...files, ...(expiresIn !== undefined ? { expiresIn } : {}) }),
      })
      const data: any[] = response?.data ?? response
      return data.map((entry) => ('signedUrl' in entry ? { ...entry, signedUrl: this.absolute(entry.signedUrl) } : entry))
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * A link the client uploads one file to directly, for files too large to
   * send through upload(). With `exact`, the name is claimed now. Hand the
   * answer to uploadToSignedUrl() with the file.
   */
  async createSignedUploadUrl(opts: SignedUploadOptions): Promise<SignedUpload> {
    try {
      const projectId = this.client.getProjectId()
      const response = await this.client.request(`/api/v1/${projectId}/storage/signed-upload`, {
        method: 'POST',
        body: JSON.stringify({ bucket: 'default', ...opts }),
      })
      return response?.data ?? response
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * Upload a file to a link from createSignedUploadUrl(), then confirm it,
   * which records the stored file. Resolves to the stored file.
   */
  async uploadToSignedUrl(signed: SignedUpload, file: Blob): Promise<StorageUploadResponse> {
    try {
      if (signed.method === 'POST') {
        // A deployment storing files on its own disk takes the file through
        // upload(), with what the link was signed for: the name, whether it
        // must not be written over, whether it is public, and its checksum.
        const fields = signed.fields ?? {}
        return await this.upload(file as File, fields.path ?? signed.name, {
          bucket: fields.bucket,
          exact: fields.exact === 'true',
          ...(fields.isPublic !== undefined ? { isPublic: fields.isPublic === 'true' } : {}),
          ...(fields.checksumSha256 ? { checksumSha256: fields.checksumSha256 } : {}),
        })
      }
      const put = await fetch(signed.uploadUrl, { method: 'PUT', headers: signed.headers ?? {}, body: file })
      if (!put.ok) {
        throw new BackenlyError(`Upload to the signed link failed with status ${put.status}`, 'UPLOAD_FAILED', put.status)
      }
      const projectId = this.client.getProjectId()
      const response = await this.client.request(`/api/v1/${projectId}/storage/confirm-upload`, {
        method: 'POST',
        body: JSON.stringify({ fileId: signed.fileId }),
      })
      const data = response?.data ?? response
      return {
        url: this.absolute(data.url),
        path: data.path,
        size: data.size,
        id: data.id,
        name: data.name,
        contentType: file.type || undefined,
      } as StorageUploadResponse
    } catch (error) {
      throw normalizeError(error)
    }
  }

  /**
   * A deployment storing files on its own disk answers with a path on its own
   * origin, which a page on any other origin cannot load as it is.
   */
  private absolute(url: unknown): string {
    return typeof url === 'string' && /^\/(?!\/)/.test(url) ? `${this.client.getApiUrl()}${url}` : (url as string)
  }
}
