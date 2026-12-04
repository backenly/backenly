export interface BackenlyConfig {
  projectId: string
  /**
   * Public API key for the project. Embed directly in frontend code — it is
   * safe to expose. Optional in the browser: when omitted, the SDK
   * auto-fetches the project's public anon key via the bootstrap handshake.
   */
  apiKey?: string
  apiUrl?: string
}

export interface AuthResponse {
  token: string
  user: User
}

export interface User {
  id: string
  email: string
  name?: string
  createdAt?: string
}

export interface QueryResponse<T = any> {
  data: T[]
  count: number
}

export interface InsertResponse<T = any> {
  data: T
}

export interface UpdateResponse<T = any> {
  data: T
}

export interface DeleteResponse {
  success: boolean
}

export interface StorageUploadResponse {
  url: string
  /** Where the bytes are kept (the storage key). To find the file again, use `id` or `name`. */
  path: string
  size: number
  /** The file's id, which getUrl() and delete() take. The upload route always returns it. */
  id: string
  /**
   * The file's name in its bucket, which createSignedUrls({ bucket, paths }) takes. Without
   * `exact`, a name another file already holds gets a number (`photo_1.png`); this is the name
   * the file got. Absent from a server older than this field.
   */
  name?: string
  contentType?: string
}

export type OrderDirection = 'asc' | 'desc'

export interface OrderByOptions {
  ascending?: boolean
}

export interface QueryFilter {
  column: string
  operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike' | 'in' | 'isNull' | 'isNotNull'
  value: any
}

export interface CountResponse {
  count: number
}
