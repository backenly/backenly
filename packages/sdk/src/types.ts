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

/**
 * What `auth.signUp()` returns. While the project requires a verified email,
 * the account is created without a session: `token` is null,
 * `emailVerificationRequired` is true and `message` says what to tell the
 * person. They verify from the emailed link, then sign in.
 */
export interface SignUpResponse {
  token: string | null
  user: User
  emailVerificationRequired?: boolean
  message?: string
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

/** One page of a table, from TableClient.page(). */
export interface TablePage<T = any> {
  /** This page's rows. */
  data: T[]
  /** How many rows match, on every page. */
  total: number
  /** Whether more rows follow this page. */
  hasMore: boolean
  /** The most rows a page carries. */
  limit: number
  /** This page's number, counting from 1; absent for a page read by cursor. */
  page?: number
  /**
   * Where the next page starts: pass it as `cursor`. Null on the last page, and
   * when the rows were not read in the cursor column's order.
   */
  nextCursor: string | null
}

export interface CountResponse {
  count: number
}
